"""An organization's SAML 2.0 sign-in (Atlas is the service provider).

Atlas sends AuthnRequests with the HTTP-Redirect binding and takes responses at the ACS
with HTTP-POST. A response is accepted only when:

- it parses without a DTD or entities, and holds exactly one plain (not encrypted) assertion;
- the signature the organization asked for checks out against its IdP certificate:
  the assertion's (default), the response's, or both. Only the XML that the signature
  covers is read afterwards, so nothing unsigned can be slipped in beside it;
- the issuer is the IdP's entity id, the audience is Atlas, the bearer confirmation is
  for Atlas's ACS, and every time window holds (two minutes of clock skew);
- it answers the request Atlas sent (InResponseTo), or is unsolicited and says so;
- the assertion has not been used before.
"""

from __future__ import annotations

import base64
import binascii
import zlib
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode
from xml.sax.saxutils import escape, quoteattr

from cryptography import x509
from lxml import etree
from signxml.exceptions import InvalidInput, InvalidSignature
from signxml.verifier import SignatureConfiguration, XMLVerifier

from app.db.models import OrgSamlSettings

NS = {
    "samlp": "urn:oasis:names:tc:SAML:2.0:protocol",
    "saml": "urn:oasis:names:tc:SAML:2.0:assertion",
    "ds": "http://www.w3.org/2000/09/xmldsig#",
}
NAME_ID_FORMATS = {
    "emailAddress": "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    "persistent": "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
    "transient": "urn:oasis:names:tc:SAML:2.0:nameid-format:transient",
    "unspecified": "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified",
}
SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success"
BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer"
SKEW = timedelta(minutes=2)
MAX_RESPONSE_BYTES = 512 * 1024
EMAIL_KEYS = (
    "email",
    "mail",
    "emailaddress",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    "urn:oid:0.9.2342.19200300.100.1.3",
)
FIRST_NAME_KEYS = (
    "givenname",
    "firstname",
    "first_name",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
    "urn:oid:2.5.4.42",
)
LAST_NAME_KEYS = (
    "surname",
    "sn",
    "lastname",
    "last_name",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
    "urn:oid:2.5.4.4",
)


class SamlError(Exception):
    """The response was refused. The message is for logs and admins only."""


@dataclass(frozen=True, slots=True)
class ServiceProvider:
    entity_id: str
    acs_url: str
    sls_url: str


def service_provider(api_url: str, slug: str) -> ServiceProvider:
    base = f"{api_url.rstrip('/')}/auth/saml/{slug}"
    return ServiceProvider(f"{base}/metadata", f"{base}/acs", f"{base}/sls")


def clean_certificate(pem: str) -> str:
    """A PEM certificate (a bare base64 body is wrapped), or ValueError."""
    text = pem.strip()
    if "-----BEGIN CERTIFICATE-----" not in text:
        body = "".join(text.split())
        text = f"-----BEGIN CERTIFICATE-----\n{body}\n-----END CERTIFICATE-----"
    try:
        certificate = x509.load_pem_x509_certificate(text.encode())
    except ValueError as exc:
        raise ValueError("That is not a PEM X.509 certificate") from exc
    from cryptography.hazmat.primitives.serialization import Encoding

    return certificate.public_bytes(Encoding.PEM).decode()


def metadata_xml(sp: ServiceProvider, row: OrgSamlSettings | None) -> str:
    name_id = NAME_ID_FORMATS.get(
        row.name_id_format if row else "emailAddress", NAME_ID_FORMATS["emailAddress"]
    )
    want = "true" if (row is None or row.want_assertions_signed) else "false"
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" '
        f"entityID={quoteattr(sp.entity_id)}>"
        f'<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="{want}" '
        'protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">'
        '<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" '
        f"Location={quoteattr(sp.sls_url)}/>"
        f"<md:NameIDFormat>{escape(name_id)}</md:NameIDFormat>"
        '<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" '
        f'Location={quoteattr(sp.acs_url)} index="0" isDefault="true"/>'
        "</md:SPSSODescriptor></md:EntityDescriptor>"
    )


def _instant(at: datetime) -> str:
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def login_redirect(
    sp: ServiceProvider,
    row: OrgSamlSettings,
    *,
    request_id: str,
    relay_state: str,
    now: datetime | None = None,
) -> str:
    name_id = NAME_ID_FORMATS.get(row.name_id_format, NAME_ID_FORMATS["emailAddress"])
    request = (
        '<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" '
        'xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" '
        f'ID={quoteattr(request_id)} Version="2.0" '
        f'IssueInstant="{_instant(now or datetime.now(UTC))}" '
        f"Destination={quoteattr(row.idp_sso_url)} "
        f"AssertionConsumerServiceURL={quoteattr(sp.acs_url)} "
        'ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">'
        f"<saml:Issuer>{escape(sp.entity_id)}</saml:Issuer>"
        f"<samlp:NameIDPolicy Format={quoteattr(name_id)} "
        'AllowCreate="true"/>'
        "</samlp:AuthnRequest>"
    )
    compressor = zlib.compressobj(wbits=-15)
    deflated = compressor.compress(request.encode()) + compressor.flush()
    query = urlencode(
        {"SAMLRequest": base64.b64encode(deflated).decode(), "RelayState": relay_state}
    )
    joiner = "&" if "?" in row.idp_sso_url else "?"
    return f"{row.idp_sso_url}{joiner}{query}"


@dataclass(frozen=True, slots=True)
class SamlPerson:
    subject: str
    email: str | None
    name: str
    assertion_id: str
    expires_at: datetime


def _parse(raw: bytes) -> Any:
    parser = etree.XMLParser(
        resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False
    )
    try:
        root = etree.fromstring(raw, parser=parser)
    except etree.XMLSyntaxError as exc:
        raise SamlError("Response is not XML") from exc
    if root.getroottree().docinfo.doctype:
        raise SamlError("Response has a DTD")
    return root


def _time(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise SamlError("Bad timestamp") from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _text(element: Any) -> str:
    """All text of an element, comments left out but the text around them kept."""
    if element is None:
        return ""
    parts = [element.text or ""]
    for child in element:
        if not isinstance(child.tag, str):  # a comment or processing instruction
            parts.append(child.tail or "")
        else:
            parts.append(_text(child))
            parts.append(child.tail or "")
    return "".join(parts).strip()


# Only the element's own signature (a direct child) counts, wherever the IdP put it.
_OWN_SIGNATURE = SignatureConfiguration(location="./")


def _verified(xml: bytes, certificate: str, expected_tag: str, expected_id: str) -> Any:
    try:
        result = XMLVerifier().verify(xml, x509_cert=certificate, expect_config=_OWN_SIGNATURE)
    except (InvalidSignature, InvalidInput) as exc:
        raise SamlError(f"Signature check failed: {exc}") from exc
    if isinstance(result, list):
        raise SamlError("Unexpected signature layout")
    signed = result.signed_xml
    if signed is None or signed.tag != expected_tag or signed.get("ID") != expected_id:
        raise SamlError("The signature covers something else")
    return signed


def read_response(
    encoded: str,
    row: OrgSamlSettings,
    sp: ServiceProvider,
    *,
    expected_request_id: str | None,
    now: datetime | None = None,
) -> SamlPerson:
    if not (row.want_assertions_signed or row.want_response_signed):
        raise SamlError("Neither the response nor the assertion is required to be signed")
    now = now or datetime.now(UTC)
    if len(encoded) > MAX_RESPONSE_BYTES * 4 // 3 + 4:
        raise SamlError("Response is too large")
    try:
        raw = base64.b64decode("".join(encoded.split()), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SamlError("Response is not base64") from exc
    root = _parse(raw)
    response_tag = f"{{{NS['samlp']}}}Response"
    assertion_tag = f"{{{NS['saml']}}}Assertion"
    if root.tag != response_tag:
        raise SamlError("Not a SAML Response")
    if root.findall("saml:EncryptedAssertion", NS):
        raise SamlError("Encrypted assertions aren't supported")

    response = root
    if row.want_response_signed:
        if root.find("ds:Signature", NS) is None:
            raise SamlError("The response is not signed")
        response = _verified(raw, row.idp_cert_pem, response_tag, root.get("ID") or "")
    assertions = response.findall("saml:Assertion", NS)
    if len(assertions) != 1:
        raise SamlError("Expected exactly one assertion")
    assertion = assertions[0]
    if row.want_assertions_signed:
        if assertion.find("ds:Signature", NS) is None:
            raise SamlError("The assertion is not signed")
        assertion = _verified(
            etree.tostring(assertion), row.idp_cert_pem, assertion_tag, assertion.get("ID") or ""
        )

    status = response.find("samlp:Status/samlp:StatusCode", NS)
    if status is None or status.get("Value") != SUCCESS:
        raise SamlError("The IdP did not report success")
    destination = response.get("Destination")
    if destination and destination != sp.acs_url:
        raise SamlError("Response is for another destination")
    in_response_to = response.get("InResponseTo")
    if expected_request_id is None and in_response_to:
        raise SamlError("Response answers a request Atlas does not know")
    if expected_request_id is not None and in_response_to != expected_request_id:
        raise SamlError("Response answers another request")

    if _text(assertion.find("saml:Issuer", NS)) != row.idp_entity_id:
        raise SamlError("Assertion is from another issuer")
    conditions = assertion.find("saml:Conditions", NS)
    if conditions is None:
        raise SamlError("Assertion has no conditions")
    not_before = _time(conditions.get("NotBefore"))
    not_after = _time(conditions.get("NotOnOrAfter"))
    if not_before and now + SKEW < not_before:
        raise SamlError("Assertion is not valid yet")
    if not_after and now - SKEW >= not_after:
        raise SamlError("Assertion has expired")
    audiences = [
        _text(item) for item in conditions.findall("saml:AudienceRestriction/saml:Audience", NS)
    ]
    if sp.entity_id not in audiences:
        raise SamlError("Assertion is for another audience")

    subject = assertion.find("saml:Subject", NS)
    if subject is None:
        raise SamlError("Assertion has no subject")
    confirmed_until: datetime | None = None
    for confirmation in subject.findall("saml:SubjectConfirmation", NS):
        if confirmation.get("Method") != BEARER:
            continue
        data = confirmation.find("saml:SubjectConfirmationData", NS)
        if data is None or data.get("Recipient") != sp.acs_url:
            continue
        until = _time(data.get("NotOnOrAfter"))
        if until is None or now - SKEW >= until:
            continue
        data_reply = data.get("InResponseTo")
        if (expected_request_id is None and data_reply) or (
            expected_request_id is not None and data_reply != expected_request_id
        ):
            continue
        confirmed_until = until
        break
    if confirmed_until is None:
        raise SamlError("No valid bearer confirmation for Atlas")

    name_id = subject.find("saml:NameID", NS)
    name_id_value = _text(name_id)
    if not name_id_value:
        raise SamlError("Assertion has no NameID")
    attributes: dict[str, list[str]] = {}
    for attribute in assertion.findall("saml:AttributeStatement/saml:Attribute", NS):
        values = [_text(value) for value in attribute.findall("saml:AttributeValue", NS)]
        for key in (attribute.get("Name"), attribute.get("FriendlyName")):
            if key:
                attributes.setdefault(key.lower(), []).extend(v for v in values if v)

    def first(configured: str, fallbacks: tuple[str, ...]) -> str:
        for key in [configured.lower()] if configured else list(fallbacks):
            for value in attributes.get(key, []):
                return value
        return ""

    email = first(row.email_attribute, EMAIL_KEYS).lower()
    email_format = name_id is not None and name_id.get("Format") == NAME_ID_FORMATS["emailAddress"]
    if (
        not email
        and "@" in name_id_value
        and (email_format or row.name_id_format == "emailAddress")
    ):
        email = name_id_value.lower()
    if email and "@" not in email:
        email = ""
    given = first(row.first_name_attribute, FIRST_NAME_KEYS)
    family = first(row.last_name_attribute, LAST_NAME_KEYS)
    name = " ".join(part for part in (given, family) if part) or (
        email.split("@")[0] if email else ""
    )
    assertion_id = assertion.get("ID") or ""
    if not assertion_id:
        raise SamlError("Assertion has no ID")
    expires = min(filter(None, [not_after, confirmed_until]))
    subject_value = name_id_value.lower() if "@" in name_id_value else name_id_value
    return SamlPerson(
        subject_value[:255], email or None, name or "SSO user", assertion_id[:200], expires
    )
