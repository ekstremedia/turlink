//! Plain-`std` lockfile and `rustc` version parsers shared between `build.rs` and `app::support::tech_stack`.
//!
//! Kept free of external dependencies so `build.rs` needs no `[build-dependencies]` while integration
//! tests can exercise the exact same parsing and SemVer comparison directly.

use std::cmp::Ordering;

/// Extracts the highest SemVer version of `package` from a `Cargo.lock` document.
///
/// Returns an error naming both `package` and `file_name` when no matching `[[package]]` entry exists.
pub fn cargo_lock_version(contents: &str, package: &str, file_name: &str) -> Result<String, String> {
    let mut best: Option<String> = None;
    let mut in_package = false;
    let mut current_name: Option<&str> = None;
    let mut current_version: Option<&str> = None;

    let flush = |best: &mut Option<String>, name: Option<&str>, version: Option<&str>| {
        if let (Some(name), Some(version)) = (name, version)
            && name == package
            && best
                .as_deref()
                .is_none_or(|prev| compare_versions(version, prev) == Ordering::Greater)
        {
            *best = Some(version.to_owned());
        }
    };

    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line == "[[package]]" {
            flush(&mut best, current_name, current_version);
            in_package = true;
            current_name = None;
            current_version = None;
            continue;
        }
        if line.starts_with('[') {
            flush(&mut best, current_name, current_version);
            in_package = false;
            current_name = None;
            current_version = None;
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some(value) = parse_toml_string_field(line, "name") {
            current_name = Some(value);
        } else if let Some(value) = parse_toml_string_field(line, "version") {
            current_version = Some(value);
        }
    }
    flush(&mut best, current_name, current_version);

    best.ok_or_else(|| format!("tech-stack: `{package}` was not found in `{file_name}`"))
}

/// Extracts the highest SemVer version of `package` from a `package-lock.json` document (v2/v3 `"packages"` map).
///
/// Returns an error naming both `package` and `file_name` when no matching entry exists.
pub fn package_lock_version(contents: &str, package: &str, file_name: &str) -> Result<String, String> {
    let mut cursor = JsonCursor::new(contents);
    cursor.skip_ws();
    cursor
        .expect_byte(b'{')
        .map_err(|err| format!("tech-stack: failed to parse `{file_name}`: {err}"))?;

    let direct_key = format!("node_modules/{package}");
    let nested_suffix = format!("/node_modules/{package}");
    let mut best: Option<String> = None;
    let mut found_packages = false;

    cursor.skip_ws();
    if cursor.peek() != Some(b'}') {
        loop {
            let key = cursor
                .parse_string()
                .map_err(|err| format!("tech-stack: failed to parse `{file_name}`: {err}"))?;
            cursor.skip_ws();
            cursor
                .expect_byte(b':')
                .map_err(|err| format!("tech-stack: failed to parse `{file_name}`: {err}"))?;
            cursor.skip_ws();

            if key == "packages" {
                found_packages = true;
                collect_package_versions(&mut cursor, &direct_key, &nested_suffix, &mut best)
                    .map_err(|err| format!("tech-stack: failed to parse `{file_name}`: {err}"))?;
            } else {
                cursor
                    .skip_value()
                    .map_err(|err| format!("tech-stack: failed to parse `{file_name}`: {err}"))?;
            }

            cursor.skip_ws();
            match cursor.peek() {
                Some(b',') => {
                    cursor.bump();
                    cursor.skip_ws();
                }
                Some(b'}') => break,
                _ => {
                    return Err(format!(
                        "tech-stack: failed to parse `{file_name}`: expected `,` or `}}`"
                    ));
                }
            }
        }
    }

    if !found_packages {
        return Err(format!("tech-stack: missing `packages` object in `{file_name}`"));
    }

    best.ok_or_else(|| format!("tech-stack: `{package}` was not found in `{file_name}`"))
}

/// Extracts the compiler version from `rustc --version` output (e.g. `"rustc 1.100.1 (...)"` -> `"1.100.1"`).
pub fn rustc_version(output: &str) -> Result<String, String> {
    let mut parts = output.split_whitespace();
    let binary = parts.next();
    let version = parts.next();
    match (binary, version) {
        (Some("rustc"), Some(ver)) if !ver.is_empty() => Ok(ver.to_owned()),
        _ => Err(format!("tech-stack: unexpected `rustc --version` output: {output:?}")),
    }
}

/// Compares two SemVer-style version strings, placing higher versions greater and stable releases above
/// pre-releases of the same numeric core (e.g. `0.10.0 > 0.9.0` and `3.6.0 > 3.6.0-rc.19`).
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (a_core, a_pre) = split_version(a);
    let (b_core, b_pre) = split_version(b);

    let a_nums: Vec<u64> = a_core.split('.').map(|s| s.parse::<u64>().unwrap_or(0)).collect();
    let b_nums: Vec<u64> = b_core.split('.').map(|s| s.parse::<u64>().unwrap_or(0)).collect();
    let max_len = a_nums.len().max(b_nums.len());
    for i in 0..max_len {
        let an = a_nums.get(i).copied().unwrap_or(0);
        let bn = b_nums.get(i).copied().unwrap_or(0);
        match an.cmp(&bn) {
            Ordering::Equal => continue,
            non_eq => return non_eq,
        }
    }

    match (a_pre, b_pre) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(ap), Some(bp)) => compare_prerelease(ap, bp),
    }
}

fn split_version(version: &str) -> (&str, Option<&str>) {
    let without_build = version.split('+').next().unwrap_or(version);
    match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    }
}

fn compare_prerelease(a: &str, b: &str) -> Ordering {
    let a_parts: Vec<&str> = a.split('.').collect();
    let b_parts: Vec<&str> = b.split('.').collect();
    for (ap, bp) in a_parts.iter().zip(b_parts.iter()) {
        let ord = match (ap.parse::<u64>(), bp.parse::<u64>()) {
            (Ok(an), Ok(bn)) => an.cmp(&bn),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => ap.cmp(bp),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    a_parts.len().cmp(&b_parts.len())
}

fn parse_toml_string_field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(key)?.trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn collect_package_versions(
    cursor: &mut JsonCursor<'_>,
    direct_key: &str,
    nested_suffix: &str,
    best: &mut Option<String>,
) -> Result<(), &'static str> {
    cursor.expect_byte(b'{')?;
    cursor.skip_ws();
    if cursor.peek() == Some(b'}') {
        cursor.bump();
        return Ok(());
    }

    loop {
        let entry_key = cursor.parse_string()?;
        cursor.skip_ws();
        cursor.expect_byte(b':')?;
        cursor.skip_ws();

        if entry_key == direct_key || entry_key.ends_with(nested_suffix) {
            if let Some(version) = parse_package_entry_version(cursor)?
                && best
                    .as_deref()
                    .is_none_or(|prev| compare_versions(&version, prev) == Ordering::Greater)
            {
                *best = Some(version);
            }
        } else {
            cursor.skip_value()?;
        }

        cursor.skip_ws();
        match cursor.peek() {
            Some(b',') => {
                cursor.bump();
                cursor.skip_ws();
            }
            Some(b'}') => {
                cursor.bump();
                return Ok(());
            }
            _ => return Err("expected `,` or `}` in `packages`"),
        }
    }
}

fn parse_package_entry_version(cursor: &mut JsonCursor<'_>) -> Result<Option<String>, &'static str> {
    cursor.expect_byte(b'{')?;
    cursor.skip_ws();
    if cursor.peek() == Some(b'}') {
        cursor.bump();
        return Ok(None);
    }

    let mut version = None;
    loop {
        let key = cursor.parse_string()?;
        cursor.skip_ws();
        cursor.expect_byte(b':')?;
        cursor.skip_ws();

        if key == "version" && cursor.peek() == Some(b'"') {
            version = Some(cursor.parse_string()?);
        } else {
            cursor.skip_value()?;
        }

        cursor.skip_ws();
        match cursor.peek() {
            Some(b',') => {
                cursor.bump();
                cursor.skip_ws();
            }
            Some(b'}') => {
                cursor.bump();
                return Ok(version);
            }
            _ => return Err("expected `,` or `}` in package entry"),
        }
    }
}

/// Minimal streaming JSON cursor so `build.rs` can read `package-lock.json` without `serde_json`.
struct JsonCursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonCursor<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn expect_byte(&mut self, expected: u8) -> Result<(), &'static str> {
        if self.bump() == Some(expected) {
            Ok(())
        } else {
            Err("unexpected token")
        }
    }

    fn parse_string(&mut self) -> Result<String, &'static str> {
        self.expect_byte(b'"')?;
        let mut out = String::new();
        while let Some(b) = self.bump() {
            match b {
                b'"' => return Ok(out),
                b'\\' => {
                    let esc = self.bump().ok_or("unterminated escape")?;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = self.parse_hex4()?;
                            if let Some(ch) = char::from_u32(code) {
                                out.push(ch);
                            }
                        }
                        _ => return Err("invalid escape sequence"),
                    }
                }
                _ => {
                    // Preserve UTF-8 multi-byte sequences directly from the source slice.
                    let start = self.pos - 1;
                    while let Some(next) = self.peek() {
                        if next == b'"' || next == b'\\' {
                            break;
                        }
                        self.pos += 1;
                    }
                    let chunk = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "invalid utf-8")?;
                    out.push_str(chunk);
                }
            }
        }
        Err("unterminated string")
    }

    fn parse_hex4(&mut self) -> Result<u32, &'static str> {
        let mut val = 0u32;
        for _ in 0..4 {
            let b = self.bump().ok_or("truncated unicode escape")?;
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u32,
                b'a'..=b'f' => (b - b'a' + 10) as u32,
                b'A'..=b'F' => (b - b'A' + 10) as u32,
                _ => return Err("invalid hex digit"),
            };
            val = (val << 4) | digit;
        }
        Ok(val)
    }

    fn skip_value(&mut self) -> Result<(), &'static str> {
        self.skip_ws();
        match self.peek().ok_or("unexpected EOF")? {
            b'"' => {
                let _ = self.parse_string()?;
                Ok(())
            }
            b'{' => {
                self.bump();
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.bump();
                    return Ok(());
                }
                loop {
                    let _ = self.parse_string()?;
                    self.skip_ws();
                    self.expect_byte(b':')?;
                    self.skip_value()?;
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => {
                            self.bump();
                            self.skip_ws();
                        }
                        Some(b'}') => {
                            self.bump();
                            return Ok(());
                        }
                        _ => return Err("expected `,` or `}` in object"),
                    }
                }
            }
            b'[' => {
                self.bump();
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.bump();
                    return Ok(());
                }
                loop {
                    self.skip_value()?;
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => {
                            self.bump();
                            self.skip_ws();
                        }
                        Some(b']') => {
                            self.bump();
                            return Ok(());
                        }
                        _ => return Err("expected `,` or `]` in array"),
                    }
                }
            }
            b't' => self.expect_literal(b"true"),
            b'f' => self.expect_literal(b"false"),
            b'n' => self.expect_literal(b"null"),
            b'-' | b'0'..=b'9' => {
                while let Some(b) = self.peek() {
                    if matches!(b, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                Ok(())
            }
            _ => Err("unexpected value"),
        }
    }

    fn expect_literal(&mut self, literal: &[u8]) -> Result<(), &'static str> {
        if self.bytes.get(self.pos..self.pos + literal.len()) == Some(literal) {
            self.pos += literal.len();
            Ok(())
        } else {
            Err("invalid literal")
        }
    }
}
