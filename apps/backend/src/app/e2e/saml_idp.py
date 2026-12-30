"""A stand-in SAML 2.0 identity provider for an organization's SAML sign-in.

The browser half lives in the tests: when Atlas sends the browser to the IdP's sign-in
URL with an AuthnRequest, the test asks ``POST /e2e/saml/respond`` for the response the
IdP would post back, then posts it to Atlas's ACS itself. This module reads the request
(its ID, the ACS and the service provider's entity id) and answers it like a real IdP:
an assertion for the account the test picked, signed with the key behind the
certificate from ``GET /e2e/saml/idp``. A test can also ask for what a real IdP never
sends: no signature, the wrong key, a changed name after signing, or a response nobody
asked for.
"""

from __future__ import annotations

import base64
import uuid
import zlib
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from urllib.parse import parse_qs, urlsplit
from xml.sax.saxutils import escape, quoteattr

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from lxml import etree
from signxml.signer import XMLSigner

ENTITY_ID = "https://sso.e2e.example/saml/metadata"
SSO_URL = "https://sso.e2e.example/saml/sso"
SLO_URL = "https://sso.e2e.example/saml/slo"
NS = {
    "samlp": "urn:oasis:names:tc:SAML:2.0:protocol",
    "saml": "urn:oasis:names:tc:SAML:2.0:assertion",
}
EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"
SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success"

Signing = Literal["assertion", "response", "both", "none"]


def _keys(common_name: str) -> tuple[bytes, str]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=3650))
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    return key_pem, cert.public_bytes(serialization.Encoding.PEM).decode()


_KEY, CERT = _keys("sso.e2e.example")
_OTHER_KEY, _OTHER_CERT = _keys("someone-else.e2e.example")


def idp() -> dict[str, str]:
    return {"entity_id": ENTITY_ID, "sso_url": SSO_URL, "slo_url": SLO_URL, "certificate": CERT}


def read_request(login_url: str) -> dict[str, str]:
    """The AuthnRequest Atlas sent: its ID, ACS, issuer (the SP) and the RelayState."""
    params = {k: v[0] for k, v in parse_qs(urlsplit(login_url).query).items()}
    raw = zlib.decompress(base64.b64decode(params["SAMLRequest"]), wbits=-15)
    root = etree.fromstring(raw, etree.XMLParser(resolve_entities=False, no_network=True))
    issuer = root.find("saml:Issuer", NS)
    return {
        "id": root.get("ID") or "",
        "acs_url": root.get("AssertionConsumerServiceURL") or "",
        "sp_entity_id": (issuer.text if issuer is not None else "") or "",
        "relay_state": params.get("RelayState", ""),
    }


def _instant(at: datetime) -> str:
    return at.strftime("%Y-%m-%dT%H:%M:%SZ")


def _sign(element: Any, key: bytes, cert: str) -> Any:
    return XMLSigner(c14n_algorithm="http://www.w3.org/2001/10/xml-exc-c14n#").sign(
        element, key=key, cert=cert, reference_uri=element.get("ID")
    )


def respond(
    *,
    acs_url: str,
    sp_entity_id: str,
    request_id: str | None,
    account: dict[str, Any],
    signing: Signing = "assertion",
    wrong_key: bool = False,
    tamper_email: str | None = None,
    issuer: str = ENTITY_ID,
    expired: bool = False,
) -> str:
    """A base64 SAMLResponse, as the IdP would post it to the ACS."""
    now = datetime.now(UTC) - (timedelta(minutes=30) if expired else timedelta())
    not_after = _instant(now + timedelta(minutes=5))
    email = str(account.get("email") or "")
    name_id = str(account.get("name_id") or email)
    reply = f" InResponseTo={quoteattr(request_id)}" if request_id else ""
    attributes = "".join(
        f"<saml:Attribute Name={quoteattr(name)}><saml:AttributeValue>{escape(str(value))}"
        "</saml:AttributeValue></saml:Attribute>"
        for name, value in (
            ("email", email),
            ("givenName", account.get("first_name")),
            ("sn", account.get("last_name")),
        )
        if value
    )
    assertion_id = f"_a{uuid.uuid4().hex}"
    assertion = etree.fromstring(
        f'<saml:Assertion xmlns:saml="{NS["saml"]}" ID="{assertion_id}" Version="2.0" '
        f'IssueInstant="{_instant(now)}">'
        f"<saml:Issuer>{escape(issuer)}</saml:Issuer>"
        f'<saml:Subject><saml:NameID Format="{EMAIL_FORMAT}">{escape(name_id)}</saml:NameID>'
        '<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">'
        f"<saml:SubjectConfirmationData Recipient={quoteattr(acs_url)} "
        f'NotOnOrAfter="{not_after}"{reply}/></saml:SubjectConfirmation></saml:Subject>'
        f'<saml:Conditions NotBefore="{_instant(now - timedelta(minutes=1))}" '
        f'NotOnOrAfter="{not_after}"><saml:AudienceRestriction>'
        f"<saml:Audience>{escape(sp_entity_id)}</saml:Audience>"
        "</saml:AudienceRestriction></saml:Conditions>"
        f'<saml:AuthnStatement AuthnInstant="{_instant(now)}"/>'
        f"<saml:AttributeStatement>{attributes}</saml:AttributeStatement>"
        "</saml:Assertion>"
    )
    key, cert = (_OTHER_KEY, _OTHER_CERT) if wrong_key else (_KEY, CERT)
    if signing in ("assertion", "both"):
        assertion = _sign(assertion, key, cert)
    response = etree.fromstring(
        f'<samlp:Response xmlns:samlp="{NS["samlp"]}" xmlns:saml="{NS["saml"]}" '
        f'ID="_r{uuid.uuid4().hex}" Version="2.0" IssueInstant="{_instant(now)}" '
        f"Destination={quoteattr(acs_url)}{reply}>"
        f"<saml:Issuer>{escape(issuer)}</saml:Issuer>"
        f'<samlp:Status><samlp:StatusCode Value="{SUCCESS}"/></samlp:Status>'
        "</samlp:Response>"
    )
    response.append(assertion)
    if signing in ("response", "both"):
        response = _sign(response, key, cert)
    if tamper_email:
        found = response.find(".//saml:NameID", NS)
        if found is not None:
            found.text = tamper_email
    return base64.b64encode(etree.tostring(response)).decode()
