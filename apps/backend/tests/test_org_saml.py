"""SAML responses: only what the IdP signed, for Atlas, in time, once."""

from __future__ import annotations

import base64
import copy
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from lxml import etree
from signxml import XMLSigner

from app.db.models import OrgSamlSettings
from app.organizations import saml

IDP = "https://idp.example.test/entity"
SP = saml.service_provider("https://api.example.test", "acme")
NOW = datetime(2026, 12, 24, 12, 0, tzinfo=UTC)


def make_keys(common_name: str = "idp.example.test") -> tuple[bytes, str]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - timedelta(days=1))
        .not_valid_after(NOW + timedelta(days=3650))
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    return key_pem, cert.public_bytes(serialization.Encoding.PEM).decode()


KEY, CERT = make_keys()
OTHER_KEY, OTHER_CERT = make_keys("evil.example.test")


def settings_row(**changes) -> OrgSamlSettings:
    values = {
        "id": uuid.uuid4(),
        "tenant_id": uuid.uuid4(),
        "enabled": True,
        "idp_entity_id": IDP,
        "idp_sso_url": "https://idp.example.test/sso",
        "idp_slo_url": "",
        "idp_cert_pem": CERT,
        "name_id_format": "emailAddress",
        "want_assertions_signed": True,
        "want_response_signed": False,
        "email_attribute": "",
        "first_name_attribute": "",
        "last_name_attribute": "",
        "allow_signup": False,
        "signup_domains": [],
        "updated_by": "test",
    }
    values.update(changes)
    return OrgSamlSettings(**values)


def assertion_xml(
    *,
    name_id: str = "ada@acme.test",
    audience: str = SP.entity_id,
    recipient: str = SP.acs_url,
    in_response_to: str | None = "_req1",
    issuer: str = IDP,
    not_after: datetime = NOW + timedelta(minutes=5),
    assertion_id: str = "_a1",
) -> str:
    reply = f' InResponseTo="{in_response_to}"' if in_response_to else ""
    return (
        '<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" '
        f'ID="{assertion_id}" Version="2.0" IssueInstant="2026-12-24T12:00:00Z">'
        f"<saml:Issuer>{issuer}</saml:Issuer>"
        "<saml:Subject>"
        '<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">'
        f"{name_id}</saml:NameID>"
        '<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">'
        f'<saml:SubjectConfirmationData Recipient="{recipient}" '
        f'NotOnOrAfter="{not_after.strftime("%Y-%m-%dT%H:%M:%SZ")}"{reply}/>'
        "</saml:SubjectConfirmation></saml:Subject>"
        '<saml:Conditions NotBefore="2026-12-24T11:59:00Z" '
        f'NotOnOrAfter="{not_after.strftime("%Y-%m-%dT%H:%M:%SZ")}">'
        f"<saml:AudienceRestriction><saml:Audience>{audience}</saml:Audience>"
        "</saml:AudienceRestriction></saml:Conditions>"
        "<saml:AttributeStatement>"
        '<saml:Attribute Name="givenName"><saml:AttributeValue>Ada</saml:AttributeValue>'
        "</saml:Attribute>"
        '<saml:Attribute Name="sn"><saml:AttributeValue>Lovelace</saml:AttributeValue>'
        "</saml:Attribute>"
        "</saml:AttributeStatement>"
        "</saml:Assertion>"
    )


def sign(element: etree._Element, key: bytes = KEY, cert: str = CERT) -> etree._Element:
    return XMLSigner(c14n_algorithm="http://www.w3.org/2001/10/xml-exc-c14n#").sign(
        element, key=key, cert=cert, reference_uri=element.get("ID")
    )


def response_xml(
    assertion: etree._Element | str,
    *,
    in_response_to: str | None = "_req1",
    destination: str = SP.acs_url,
    status: str = saml.SUCCESS,
) -> etree._Element:
    reply = f' InResponseTo="{in_response_to}"' if in_response_to else ""
    root = etree.fromstring(
        '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" '
        'xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" '
        f'ID="_r1" Version="2.0" IssueInstant="2026-12-24T12:00:00Z" '
        f'Destination="{destination}"{reply}>'
        f"<saml:Issuer>{IDP}</saml:Issuer>"
        f'<samlp:Status><samlp:StatusCode Value="{status}"/></samlp:Status>'
        "</samlp:Response>"
    )
    if isinstance(assertion, str):
        assertion = etree.fromstring(assertion)
    root.append(assertion)
    return root


def encode(element: etree._Element) -> str:
    return base64.b64encode(etree.tostring(element)).decode()


def signed_response(**assertion_changes) -> etree._Element:
    in_response_to = assertion_changes.get("in_response_to", "_req1")
    return response_xml(
        sign(etree.fromstring(assertion_xml(**assertion_changes))),
        in_response_to=in_response_to,
    )


def read(element_or_text, row=None, request_id="_req1", now=NOW):
    encoded = element_or_text if isinstance(element_or_text, str) else encode(element_or_text)
    return saml.read_response(
        encoded, row or settings_row(), SP, expected_request_id=request_id, now=now
    )


def test_signed_assertion_is_accepted():
    person = read(signed_response())
    assert person.subject == "ada@acme.test"
    assert person.email == "ada@acme.test"
    assert person.name == "Ada Lovelace"
    assert person.assertion_id == "_a1"


def test_unsolicited_response_needs_no_request():
    person = read(signed_response(in_response_to=None), request_id=None)
    assert person.email == "ada@acme.test"
    with pytest.raises(saml.SamlError, match="does not know"):
        read(signed_response(), request_id=None)


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"audience": "https://other.example.test"}, "audience"),
        ({"issuer": "https://other-idp.example.test"}, "issuer"),
        ({"recipient": "https://evil.example.test/acs"}, "bearer"),
        ({"in_response_to": "_other"}, "another request"),
    ],
)
def test_wrong_assertion_fields_are_refused(changes, message):
    with pytest.raises(saml.SamlError, match=message):
        read(signed_response(**changes))


def test_expired_and_early_assertions_are_refused():
    with pytest.raises(saml.SamlError, match="expired"):
        read(signed_response(), now=NOW + timedelta(minutes=8))
    with pytest.raises(saml.SamlError, match="not valid yet"):
        read(signed_response(), now=NOW - timedelta(minutes=10))


def test_tampered_assertion_fails_the_signature():
    root = signed_response()
    name_id = root.find(".//saml:NameID", saml.NS)
    name_id.text = "boss@acme.test"
    with pytest.raises(saml.SamlError, match="Signature"):
        read(root)


def test_other_key_and_unsigned_assertions_are_refused():
    forged = response_xml(sign(etree.fromstring(assertion_xml()), OTHER_KEY, OTHER_CERT))
    with pytest.raises(saml.SamlError, match="Signature"):
        read(forged)
    with pytest.raises(saml.SamlError, match="not signed"):
        read(response_xml(assertion_xml()))


def test_signature_wrapping_is_refused():
    genuine = sign(etree.fromstring(assertion_xml()))
    # An evil assertion beside the signed one.
    two = response_xml(genuine)
    two.append(etree.fromstring(assertion_xml(name_id="boss@acme.test", assertion_id="_evil")))
    with pytest.raises(saml.SamlError, match="exactly one"):
        read(two)
    # The evil assertion carries the genuine signature (which points at _a1 elsewhere).
    evil = etree.fromstring(assertion_xml(name_id="boss@acme.test", assertion_id="_evil"))
    evil.insert(1, copy.deepcopy(genuine.find("ds:Signature", saml.NS)))
    wrapped = response_xml(evil)
    hidden = etree.SubElement(wrapped, f"{{{saml.NS['samlp']}}}Extensions")
    hidden.append(copy.deepcopy(genuine))
    with pytest.raises(saml.SamlError):
        read(wrapped)
    # The evil assertion reuses the genuine ID.
    same_id = etree.fromstring(assertion_xml(name_id="boss@acme.test"))
    same_id.insert(1, copy.deepcopy(genuine.find("ds:Signature", saml.NS)))
    with pytest.raises(saml.SamlError, match="Signature"):
        read(response_xml(same_id))


def test_comment_inside_name_id_does_not_shorten_it():
    root = signed_response(name_id="ada@acme.test.evil.example")
    raw = (
        etree.tostring(root)
        .decode()
        .replace("ada@acme.test.evil.example", "ada@acme.test<!-- x -->.evil.example")
    )
    person = read(base64.b64encode(raw.encode()).decode())
    assert person.subject == "ada@acme.test.evil.example"
    assert person.email == "ada@acme.test.evil.example"


def test_response_signature_when_required():
    row = settings_row(want_assertions_signed=False, want_response_signed=True)
    with pytest.raises(saml.SamlError, match="response is not signed"):
        read(signed_response(), row=row)
    response = sign(response_xml(assertion_xml()))
    assert read(response, row=row).email == "ada@acme.test"
    both = settings_row(want_assertions_signed=True, want_response_signed=True)
    assert read(sign(signed_response()), row=both).email == "ada@acme.test"
    # A signed response whose content was changed afterwards.
    tampered = sign(response_xml(assertion_xml()))
    tampered.find(".//saml:NameID", saml.NS).text = "boss@acme.test"
    with pytest.raises(saml.SamlError, match="Signature"):
        read(tampered, row=row)


def test_failed_status_destination_and_garbage_are_refused():
    failed = response_xml(
        sign(etree.fromstring(assertion_xml())),
        status="urn:oasis:names:tc:SAML:2.0:status:Requester",
    )
    with pytest.raises(saml.SamlError, match="success"):
        read(failed)
    elsewhere = response_xml(
        sign(etree.fromstring(assertion_xml())), destination="https://evil.example.test/acs"
    )
    with pytest.raises(saml.SamlError, match="destination"):
        read(elsewhere)
    with pytest.raises(saml.SamlError, match="base64"):
        read("not base64!!")
    doctype = (
        b'<!DOCTYPE x [<!ENTITY e "boom">]><samlp:Response xmlns:samlp="x">&e;</samlp:Response>'
    )
    with pytest.raises(saml.SamlError):
        read(base64.b64encode(doctype).decode())
    encrypted = response_xml(assertion_xml())
    encrypted.append(etree.Element(f"{{{saml.NS['saml']}}}EncryptedAssertion"))
    with pytest.raises(saml.SamlError, match="Encrypted"):
        read(encrypted)


def test_neither_signature_required_is_refused():
    row = settings_row(want_assertions_signed=False, want_response_signed=False)
    with pytest.raises(saml.SamlError, match="required"):
        read(signed_response(), row=row)


def test_certificate_cleaning_and_metadata():
    body = "".join(CERT.splitlines()[1:-1])
    assert saml.clean_certificate(body).startswith("-----BEGIN CERTIFICATE-----")
    with pytest.raises(ValueError):
        saml.clean_certificate("not a certificate")
    metadata = saml.metadata_xml(SP, settings_row())
    root = etree.fromstring(metadata.encode())
    assert root.get("entityID") == SP.entity_id
    assert SP.acs_url in metadata and 'WantAssertionsSigned="true"' in metadata


def test_pretty_printed_response_signed_after_issuer():
    """As IdPs send it: indented, the response signature right after the Issuer."""
    response = response_xml(assertion_xml())
    placeholder = etree.Element(f"{{{saml.NS['ds']}}}Signature", Id="placeholder")
    response.insert(1, placeholder)
    pretty = etree.fromstring(etree.tostring(response, pretty_print=True))
    plain = pretty.find("saml:Assertion", saml.NS)
    signed_assertion = sign(plain)
    signed_assertion.tail = plain.tail
    pretty.replace(plain, signed_assertion)
    signed = sign(pretty)
    own = signed.find("ds:Signature", saml.NS)
    assert signed.index(own) == 1 and own.tail and own.tail.strip() == ""
    both = settings_row(want_assertions_signed=True, want_response_signed=True)
    assert read(signed, row=both).email == "ada@acme.test"
    only_response = settings_row(want_assertions_signed=False, want_response_signed=True)
    assert read(signed, row=only_response).email == "ada@acme.test"
