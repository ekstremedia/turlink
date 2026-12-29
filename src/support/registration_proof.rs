//! Short-lived, single-use ALTCHA proofs for creating an account, shared by the website and the mobile API.

use altcha::{Challenge, CreateChallengeOptions, Payload, VerifySolutionOptions, create_challenge, verify_solution};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hkdf::Hkdf;
use laravel::cache;
use laravel::time::SignedDuration;
use sha2::Sha256;

const LIFETIME: i64 = 300;
const ALGORITHM: &str = "PBKDF2/SHA-256";
const COST: u32 = 2_000;
const MAX_ENCODED: usize = 4096;

/// The HTTP fixture can fake proof of work. Neither an environment variable nor client input controls this.
pub(crate) fn required() -> bool {
    laravel::config()
        .get::<crate::testing::SyntheticRegistrations>()
        .is_none()
}

/// Domain separation keeps the challenge and solution signing keys independent of each other and of cookies.
fn keys() -> laravel::Result<(String, String)> {
    let config = laravel::config();
    let Some(master) = config.app.key.as_deref().filter(|key| key.trim().len() >= 32) else {
        laravel::abort!(503);
    };
    let mut secrets = [0u8; 64];
    Hkdf::<Sha256>::new(None, master.as_bytes())
        .expand(b"turlink/registration/altcha/v2", &mut secrets)
        .expect("two 32-byte keys fit HKDF-SHA256");
    Ok((STANDARD.encode(&secrets[..32]), STANDARD.encode(&secrets[32..])))
}

/// Make one signed challenge without writing to the cache or including any personal information.
pub(crate) async fn issue() -> laravel::Result<Challenge> {
    let (sign, check) = keys()?;
    let expires_at = laravel::now().timestamp().as_second() + LIFETIME;
    // The issuer does one derivation, the client a bounded number. Keep the derivation off the async executor.
    let result = tokio::task::spawn_blocking(move || {
        create_challenge(CreateChallengeOptions {
            algorithm: ALGORITHM.into(),
            cost: COST,
            counter: Some(rand::random_range(300..=900)),
            expires_at: Some(expires_at),
            hmac_signature_secret: Some(sign),
            hmac_key_signature_secret: Some(check),
            ..Default::default()
        })
    })
    .await;
    let Ok(Ok(challenge)) = result else {
        laravel::abort!(503);
    };
    Ok(challenge)
}

/// Verify the signed profile before claiming the nonce. The cache claim is atomic across both registration routes.
pub(crate) async fn consume(encoded: &str) -> laravel::Result<bool> {
    if encoded.len() > MAX_ENCODED {
        return Ok(false);
    }
    let Some(payload) = STANDARD
        .decode(encoded)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Payload>(&bytes).ok())
    else {
        return Ok(false);
    };
    let params = &payload.challenge.parameters;
    let now = laravel::now().timestamp().as_second();
    // Require the deterministic profile we issue. A submission cannot choose the server's verification workload.
    if params.algorithm != ALGORITHM
        || params.cost != COST
        || params.key_length != 32
        || params.key_signature.as_ref().is_none_or(|s| s.len() != 64)
        || !params.expires_at.is_some_and(|end| end > now && end <= now + LIFETIME)
    {
        return Ok(false);
    }
    let (sign, check) = keys()?;
    let result = verify_solution(VerifySolutionOptions {
        hmac_key_signature_secret: Some(check),
        ..VerifySolutionOptions::new(&payload.challenge, &payload.solution, sign)
    });
    if !result.is_ok_and(|answer| answer.verified) {
        return Ok(false);
    }
    // Never store the proof. Consume it even if account validation later fails. A cache outage must not grant access.
    let key = format!("registration:altcha:{}", params.nonce);
    cache::add(&key, true, SignedDuration::from_secs(LIFETIME)).await
}
