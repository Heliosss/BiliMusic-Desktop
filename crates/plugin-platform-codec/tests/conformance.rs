//! Cross-language conformance shared with `packages/plugin-platform`.
//!
//! The fixture is a static JSON file so `cargo test` never invokes Node. This
//! test parses it with a tiny zero-dependency JSON reader to keep the crate's
//! dependency graph empty.

use plugin_platform_codec::{CodecError, TextDecodeOptions, base64, text};
use std::collections::BTreeMap;

const FIXTURE: &str =
    include_str!("../../../packages/plugin-platform/fixtures/codec-conformance.json");

#[derive(Debug, Clone)]
enum Json {
    Null,
    Bool(bool),
    Number(u64),
    String(String),
    Array(Vec<Json>),
    Object(BTreeMap<String, Json>),
}

impl Json {
    fn get(&self, key: &str) -> &Json {
        match self {
            Json::Object(map) => map
                .get(key)
                .unwrap_or_else(|| panic!("missing JSON key {key}")),
            _ => panic!("expected JSON object while looking up {key}"),
        }
    }

    fn opt(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(map) => map.get(key),
            _ => panic!("expected JSON object while looking up {key}"),
        }
    }

    fn str(&self) -> &str {
        match self {
            Json::String(value) => value,
            _ => panic!("expected JSON string, got {self:?}"),
        }
    }

    fn bool(&self) -> bool {
        match self {
            Json::Bool(value) => *value,
            _ => panic!("expected JSON bool, got {self:?}"),
        }
    }

    fn array(&self) -> &[Json] {
        match self {
            Json::Array(value) => value,
            _ => panic!("expected JSON array, got {self:?}"),
        }
    }

    fn number(&self) -> usize {
        match self {
            Json::Number(value) => usize::try_from(*value).expect("number fits usize"),
            _ => panic!("expected JSON number, got {self:?}"),
        }
    }

    fn u16_vec(&self) -> Vec<u16> {
        self.array()
            .iter()
            .map(|value| u16::try_from(value.number()).expect("UTF-16 code unit"))
            .collect()
    }

    fn u8_vec(&self) -> Vec<u8> {
        self.array()
            .iter()
            .map(|value| u8::try_from(value.number()).expect("byte"))
            .collect()
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    index: usize,
}

impl<'a> Parser<'a> {
    fn parse(source: &'a str) -> Json {
        let mut parser = Self {
            bytes: source.as_bytes(),
            index: 0,
        };
        let value = parser.value();
        parser.whitespace();
        assert_eq!(parser.index, parser.bytes.len(), "trailing JSON input");
        value
    }

    fn whitespace(&mut self) {
        while self
            .bytes
            .get(self.index)
            .is_some_and(|byte| matches!(byte, b' ' | b'\n' | b'\r' | b'\t'))
        {
            self.index += 1;
        }
    }

    fn value(&mut self) -> Json {
        self.whitespace();
        match self.bytes.get(self.index).copied() {
            Some(b'{') => self.object(),
            Some(b'[') => self.array(),
            Some(b'"') => Json::String(self.string()),
            Some(b't') => {
                self.literal(b"true");
                Json::Bool(true)
            }
            Some(b'f') => {
                self.literal(b"false");
                Json::Bool(false)
            }
            Some(b'n') => {
                self.literal(b"null");
                Json::Null
            }
            Some(byte) if byte.is_ascii_digit() => self.number(),
            other => panic!("unexpected JSON token at {}: {other:?}", self.index),
        }
    }

    fn literal(&mut self, expected: &[u8]) {
        assert_eq!(
            &self.bytes[self.index..self.index + expected.len()],
            expected
        );
        self.index += expected.len();
    }

    fn object(&mut self) -> Json {
        self.index += 1;
        let mut map = BTreeMap::new();
        self.whitespace();
        if self.bytes.get(self.index) == Some(&b'}') {
            self.index += 1;
            return Json::Object(map);
        }
        loop {
            self.whitespace();
            let key = self.string();
            self.whitespace();
            assert_eq!(self.bytes.get(self.index), Some(&b':'));
            self.index += 1;
            let value = self.value();
            map.insert(key, value);
            self.whitespace();
            match self.bytes.get(self.index) {
                Some(b',') => self.index += 1,
                Some(b'}') => {
                    self.index += 1;
                    return Json::Object(map);
                }
                other => panic!("malformed JSON object at {}: {other:?}", self.index),
            }
        }
    }

    fn array(&mut self) -> Json {
        self.index += 1;
        let mut values = Vec::new();
        self.whitespace();
        if self.bytes.get(self.index) == Some(&b']') {
            self.index += 1;
            return Json::Array(values);
        }
        loop {
            values.push(self.value());
            self.whitespace();
            match self.bytes.get(self.index) {
                Some(b',') => self.index += 1,
                Some(b']') => {
                    self.index += 1;
                    return Json::Array(values);
                }
                other => panic!("malformed JSON array at {}: {other:?}", self.index),
            }
        }
    }

    fn number(&mut self) -> Json {
        let start = self.index;
        while self.bytes.get(self.index).is_some_and(u8::is_ascii_digit) {
            self.index += 1;
        }
        let value = std::str::from_utf8(&self.bytes[start..self.index])
            .unwrap()
            .parse::<u64>()
            .expect("JSON integer");
        Json::Number(value)
    }

    fn string(&mut self) -> String {
        assert_eq!(self.bytes.get(self.index), Some(&b'"'));
        self.index += 1;
        let mut out = String::new();
        while let Some(&byte) = self.bytes.get(self.index) {
            self.index += 1;
            match byte {
                b'"' => return out,
                b'\\' => {
                    let escaped = *self.bytes.get(self.index).expect("escape");
                    self.index += 1;
                    match escaped {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let first = self.hex4();
                            let scalar = if (0xd800..=0xdbff).contains(&first) {
                                assert_eq!(self.bytes.get(self.index), Some(&b'\\'));
                                assert_eq!(self.bytes.get(self.index + 1), Some(&b'u'));
                                self.index += 2;
                                let second = self.hex4();
                                assert!((0xdc00..=0xdfff).contains(&second));
                                0x10000
                                    + ((u32::from(first - 0xd800) << 10)
                                        | u32::from(second - 0xdc00))
                            } else {
                                u32::from(first)
                            };
                            out.push(char::from_u32(scalar).expect("valid JSON scalar"));
                        }
                        other => panic!("invalid JSON escape \\{}", char::from(other)),
                    }
                }
                0x00..=0x7f => out.push(char::from(byte)),
                _ => {
                    // The fixture is UTF-8; decode multi-byte sequences through
                    // the standard library one character at a time.
                    let start = self.index - 1;
                    let width = if byte & 0xe0 == 0xc0 {
                        2
                    } else if byte & 0xf0 == 0xe0 {
                        3
                    } else {
                        4
                    };
                    let slice = &self.bytes[start..start + width];
                    out.push_str(std::str::from_utf8(slice).expect("valid UTF-8 in JSON"));
                    self.index = start + width;
                }
            }
        }
        panic!("unterminated JSON string");
    }

    fn hex4(&mut self) -> u16 {
        let raw = std::str::from_utf8(&self.bytes[self.index..self.index + 4]).unwrap();
        self.index += 4;
        u16::from_str_radix(raw, 16).expect("4 hex digits")
    }
}

fn error_kind(error: &CodecError) -> &'static str {
    error.kind()
}

#[test]
fn fixture_cases_match_native_codec() {
    let fixture = Parser::parse(FIXTURE);
    assert_eq!(fixture.get("version").number(), 1);
    let cases = fixture.get("cases").array();
    assert!(!cases.is_empty(), "conformance fixture must contain cases");

    let mut seen = 0usize;
    for case in cases {
        seen += 1;
        let id = case.get("id").str();
        let api = case.get("api").str();
        let input = case.get("input");
        let expected = case.get("expected");
        match api {
            "TextEncoder.encode" => {
                let units = input.get("utf16").u16_vec();
                let actual = text::encode(&units);
                assert_eq!(actual, expected.get("bytes").u8_vec(), "case {id} ({api})");
                let bounded = text::encode_bounded(&units, actual.len())
                    .unwrap_or_else(|error| panic!("case {id}: {error}"));
                assert_eq!(bounded, actual, "case {id} bounded");
                if !actual.is_empty() {
                    assert!(text::encode_bounded(&units, actual.len() - 1).is_err());
                }
            }
            "TextEncoder.encodeInto" => {
                let units = input.get("utf16").u16_vec();
                let mut destination = input.get("destination").u8_vec();
                let result = text::encode_into(&units, &mut destination);
                assert_eq!(result.read, expected.get("read").number(), "case {id} read");
                assert_eq!(
                    result.written,
                    expected.get("written").number(),
                    "case {id} written"
                );
                assert_eq!(
                    destination,
                    expected.get("destination").u8_vec(),
                    "case {id} destination"
                );
            }
            "TextDecoder.decode" => {
                let label = input.get("label").str();
                let fatal = input.opt("fatal").is_some_and(|value| value.bool());
                let ignore_bom = input.opt("ignoreBOM").is_some_and(|value| value.bool());
                let stream = input.opt("stream").is_some_and(|value| value.bool());
                let backing = input.get("bytes").u8_vec();
                let offset = input.opt("viewOffset").map_or(0, Json::number);
                let length = input
                    .opt("viewLength")
                    .map_or(backing.len() - offset, Json::number);
                let bytes = &backing[offset..offset + length];
                let options = TextDecodeOptions {
                    fatal,
                    ignore_bom,
                    stream,
                };
                let result = text::decode_for_label(label, bytes, options);
                match expected.opt("errorKind") {
                    Some(kind) => {
                        let error = result
                            .err()
                            .unwrap_or_else(|| panic!("case {id} should fail"));
                        assert_eq!(error_kind(&error), kind.str(), "case {id} errorKind");
                        if let Some(name) = expected.opt("error") {
                            let name = name.str();
                            assert!(
                                error.js_error_name() == Some(name)
                                    || error.sdk_error_code() == Some(name),
                                "case {id}: error mapping for {name}"
                            );
                        }
                    }
                    None => {
                        let actual = result.unwrap_or_else(|error| panic!("case {id}: {error}"));
                        assert_eq!(actual, expected.get("utf16").u16_vec(), "case {id} utf16");
                    }
                }
            }
            "base64.encode" => {
                let input_bytes = input.get("bytes").u8_vec();
                let actual = base64::encode(&input_bytes);
                assert_eq!(
                    actual,
                    expected.get("text").str(),
                    "case {id} base64 encode"
                );
                let mut fixed = vec![0xffu8; actual.len() + 3];
                let written = base64::encode_into(&input_bytes, &mut fixed)
                    .unwrap_or_else(|error| panic!("case {id}: {error}"));
                assert_eq!(written, actual.len(), "case {id} base64 encode_into length");
                assert_eq!(
                    &fixed[..written],
                    actual.as_bytes(),
                    "case {id} encode_into"
                );
                assert_eq!(&fixed[written..], &[0xff; 3], "case {id} encode_into tail");
                let bounded = base64::encode_bounded(&input_bytes, actual.len())
                    .unwrap_or_else(|error| panic!("case {id}: {error}"));
                assert_eq!(bounded, actual, "case {id} base64 encode_bounded");
            }
            "base64.decode" => {
                let encoded = input.get("text").str();
                let result = base64::decode(encoded);
                match expected.opt("errorKind") {
                    Some(kind) => {
                        let error = result
                            .err()
                            .unwrap_or_else(|| panic!("case {id} should fail"));
                        assert_eq!(error_kind(&error), kind.str(), "case {id} errorKind");
                        if let Some(name) = expected.opt("error") {
                            assert_eq!(
                                error.sdk_error_code(),
                                Some(name.str()),
                                "case {id} sdk error code"
                            );
                        }
                    }
                    None => {
                        let actual = result.unwrap_or_else(|error| panic!("case {id}: {error}"));
                        let expected_bytes = expected.get("bytes").u8_vec();
                        assert_eq!(actual, expected_bytes, "case {id} base64 decode");
                        let bounded = base64::decode_bounded(encoded, expected_bytes.len())
                            .unwrap_or_else(|error| panic!("case {id}: {error}"));
                        assert_eq!(bounded, expected_bytes, "case {id} decode_bounded");
                    }
                }
            }
            other => panic!("unsupported fixture api {other} in case {id}"),
        }
    }
    assert!(seen >= 50, "expected broad fixture coverage, saw {seen}");
}
