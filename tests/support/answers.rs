//! The JSON that all three clients read. Only synthetic HTTP tests may refresh these files.
use serde_json::Value;
use std::fs;
use std::path::Path;

/// Compare the whole response, including omitted fields. Updating is an explicit local operation.
pub fn check(name: &str, body: Value) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/api")
        .join(format!("{name}.json"));
    if std::env::var("TURLINK_WRITE_ANSWERS").as_deref() == Ok("1") {
        fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&body).unwrap())).unwrap();
    }
    let expected: Value =
        serde_json::from_slice(&fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))).unwrap();
    assert_eq!(body, expected, "API answer changed: {name}");
}
