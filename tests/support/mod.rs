//! What the tests share: a software authenticator here, and in modules of their own the accounts, the people and
//! their walks, the races and the world of the policy tests.
//!
//! The authenticator is a P-256 key that builds and signs real attestation and assertion objects, so the server's checks
//! (challenge, origin, relying party, signature, counter, user verification) are the library's own and not a
//! stub's. `tests/passkeys.rs` runs it against the site's routes and `tests/api_passkeys.rs` against the app's.
//! Every credential is made up.

// Each test binary uses its own part of this module.
#![allow(dead_code)]

pub mod accounts;
pub mod answers;
pub mod mail_layout;
pub mod people;
pub mod races;
pub mod rival;
pub mod world;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn b64(bytes: impl AsRef<[u8]>) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn unb64(text: &str) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(text).expect("base64url without padding")
}

/// A passkey on a device: the private key, the credential id the server will know it by, the user
/// handle the server gave it when it was made, and the signature counter it keeps.
pub struct Authenticator {
    pub key: SigningKey,
    pub id: Vec<u8>,
    pub handle: Vec<u8>,
    /// Whether the device checked the person (fingerprint, PIN): the UV flag of what it signs.
    pub verifies: bool,
    /// Whether an assertion carries the user handle (a device may leave it out).
    pub sends_handle: bool,
}

impl Authenticator {
    /// A device whose key and credential id come from `seed`: the same seed is the same device.
    pub fn new(seed: u8) -> Self {
        Self {
            key: SigningKey::from_slice(&[seed; 32]).expect("a valid P-256 key"),
            id: vec![seed; 32],
            handle: Vec::new(),
            verifies: true,
            sends_handle: true,
        }
    }

    /// The same device, but it never checks the person: a security key with no PIN set.
    pub fn without_user_verification(mut self) -> Self {
        self.verifies = false;
        self
    }

    /// The device's answer to `navigator.credentials.create` with the server's `options`, as the
    /// browser would send it: a "none" attestation with the public key in the authenticator data.
    /// `origin` and `rp_id` are what the (possibly lying) client and device say.
    pub fn create(&mut self, options: &Value, origin: &str, rp_id: &str) -> Value {
        self.handle = unb64(options["user"]["id"].as_str().expect("a user id"));

        let point = self.key.verifying_key().to_sec1_point(false);
        let point = point.as_bytes();
        // COSE key: kty EC2, alg ES256, crv P-256, x, y.
        let mut cose = vec![0xA5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20];
        cose.extend_from_slice(&point[1..33]);
        cose.extend_from_slice(&[0x22, 0x58, 0x20]);
        cose.extend_from_slice(&point[33..65]);

        // rpIdHash, flags (user present, user verified, attested data), counter 0, AAGUID, id, key.
        let mut data = Sha256::digest(rp_id).to_vec();
        data.extend_from_slice(&[if self.verifies { 0x45 } else { 0x41 }, 0, 0, 0, 0]);
        data.extend_from_slice(&[0; 16]);
        data.extend_from_slice(&(self.id.len() as u16).to_be_bytes());
        data.extend_from_slice(&self.id);
        data.extend_from_slice(&cose);

        // CBOR: {"fmt": "none", "attStmt": {}, "authData": <bytes>}
        let mut attestation = vec![0xA3, 0x63];
        attestation.extend_from_slice(b"fmt");
        attestation.extend_from_slice(&[0x64]);
        attestation.extend_from_slice(b"none");
        attestation.extend_from_slice(&[0x67]);
        attestation.extend_from_slice(b"attStmt");
        attestation.extend_from_slice(&[0xA0, 0x68]);
        attestation.extend_from_slice(b"authData");
        attestation.extend_from_slice(&[0x58, data.len() as u8]);
        attestation.extend_from_slice(&data);

        json!({
            "id": b64(&self.id),
            "rawId": b64(&self.id),
            "type": "public-key",
            "response": {
                "clientDataJSON": b64(client_data("webauthn.create", options, origin)),
                "attestationObject": b64(attestation),
            },
        })
    }

    /// The device's answer to `navigator.credentials.get` with the server's `options`: a signature over
    /// the authenticator data (with `counter`) and the hash of the client data.
    pub fn get(&self, options: &Value, origin: &str, rp_id: &str, counter: u32) -> Value {
        let mut data = Sha256::digest(rp_id).to_vec();
        // User present, and verified when the device does it.
        data.push(if self.verifies { 0x05 } else { 0x01 });
        data.extend_from_slice(&counter.to_be_bytes());

        let client = client_data("webauthn.get", options, origin);
        let mut signed = data.clone();
        signed.extend_from_slice(&Sha256::digest(&client));
        let signature: p256::ecdsa::Signature = self.key.sign(&signed);

        json!({
            "id": b64(&self.id),
            "rawId": b64(&self.id),
            "type": "public-key",
            "response": {
                "clientDataJSON": b64(client),
                "authenticatorData": b64(data),
                "signature": b64(signature.to_der().as_bytes()),
                "userHandle": if self.sends_handle { json!(b64(&self.handle)) } else { Value::Null },
            },
        })
    }
}

/// What the browser tells the server it did: the kind of ceremony, the challenge, the origin of the page.
///
/// An Android app's Credential Manager says it differently from a browser: no `crossOrigin`, and the
/// package name beside the origin (`android:apk-key-hash:…`). The server must take both.
fn client_data(kind: &str, options: &Value, origin: &str) -> Vec<u8> {
    let data = if origin.starts_with("android:") {
        json!({ "type": kind, "challenge": options["challenge"], "origin": origin, "androidPackageName": "no.turlink.app" })
    } else {
        json!({ "type": kind, "challenge": options["challenge"], "origin": origin, "crossOrigin": false })
    };

    data.to_string().into_bytes()
}
