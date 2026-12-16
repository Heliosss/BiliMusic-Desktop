//! UTF-16 <-> UTF-8 conversion with the exact behavior of the plugin
//! platform's `TextEncoder` and `TextDecoder` polyfills.

use crate::CodecError;

/// UTF-16 code unit emitted for malformed input or an unpaired surrogate.
pub const REPLACEMENT_CHARACTER: u16 = 0xfffd;
const BOM: u16 = 0xfeff;

/// Result of [`encode_into`], mirroring `TextEncoder.encodeInto`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[cfg_attr(feature = "specta", derive(specta::Type, serde::Serialize))]
#[cfg_attr(feature = "specta", serde(rename = "CodecEncodeInto"))]
pub struct EncodeInto {
    /// Number of UTF-16 code units consumed from the input.
    #[cfg_attr(feature = "specta", specta(type = u32))]
    pub read: usize,
    /// Number of UTF-8 bytes written to the destination.
    #[cfg_attr(feature = "specta", specta(type = u32))]
    pub written: usize,
}

/// Options for [`decode`], mirroring the `TextDecoder.decode` arguments
/// that are supported by the plugin platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[cfg_attr(feature = "specta", derive(specta::Type, serde::Serialize))]
#[cfg_attr(feature = "specta", serde(rename = "CodecTextDecodeOptions"))]
pub struct TextDecodeOptions {
    /// Throw on malformed UTF-8 instead of substituting U+FFFD.
    pub fatal: bool,
    /// Keep a leading U+FEFF (the BOM) in the output.
    #[cfg_attr(feature = "specta", serde(rename = "ignoreBOM"))]
    pub ignore_bom: bool,
    /// Streaming decoding is not supported by the plugin platform.
    pub stream: bool,
}

/// Validate a `TextDecoder` label exactly like the platform polyfill.
///
/// The polyfill trims ECMAScript whitespace and ASCII-lowercases the label,
/// then accepts `utf-8`, `utf8` and `unicode-1-1-utf-8`.
pub fn validate_label(label: &str) -> Result<(), CodecError> {
    let normalized = js_trim(label).to_ascii_lowercase();
    if matches!(normalized.as_str(), "utf-8" | "utf8" | "unicode-1-1-utf-8") {
        Ok(())
    } else {
        Err(CodecError::UnsupportedLabel)
    }
}

/// Request all UTF-8 code units for a UTF-16 input (`TextEncoder.encode`).
///
/// Unpaired surrogates become U+FFFD. The returned vector is bounded by
/// `input.len() * 3` bytes; use [`encode_bounded`] or [`encode_into`] when the
/// output must fit a caller budget.
pub fn encode(input: &[u16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        let (value, consumed) = next_scalar(input, index);
        push_scalar(&mut out, value);
        index += consumed;
    }
    out
}

/// Encode a UTF-16 input with an explicit output byte budget.
///
/// Returns [`CodecError::OutputLimitExceeded`] before the output would grow
/// beyond `max_output_bytes`. This is the bounded counterpart of [`encode`].
pub fn encode_bounded(input: &[u16], max_output_bytes: usize) -> Result<Vec<u8>, CodecError> {
    let mut out = Vec::new();
    let mut index = 0;
    while index < input.len() {
        let (value, consumed) = next_scalar(input, index);
        let width = scalar_width(value);
        if out
            .len()
            .checked_add(width)
            .is_none_or(|next| next > max_output_bytes)
        {
            return Err(CodecError::OutputLimitExceeded {
                limit: max_output_bytes,
            });
        }
        push_scalar(&mut out, value);
        index += consumed;
    }
    Ok(out)
}

/// Encode as much of `input` as fits in `destination` (`TextEncoder.encodeInto`).
///
/// A scalar value is written only when its entire UTF-8 sequence fits; the
/// destination tail beyond [`EncodeInto::written`] is left untouched and no
/// surrogate pair is split. `read` counts UTF-16 code units consumed.
pub fn encode_into(input: &[u16], destination: &mut [u8]) -> EncodeInto {
    let mut read: usize = 0;
    let mut written: usize = 0;
    while read < input.len() {
        let (value, consumed) = next_scalar(input, read);
        let width = scalar_width(value);
        let Some(end) = written.checked_add(width) else {
            break;
        };
        if end > destination.len() {
            break;
        }
        write_scalar(value, &mut destination[written..end]);
        read += consumed;
        written = end;
    }
    EncodeInto { read, written }
}

/// Upper bound on UTF-16 output units produced by decoding `byte_len` bytes.
///
/// Decoded output can never exceed the input byte count: one input byte emits
/// at most one replacement unit or ASCII unit, and a four-byte scalar emits two
/// units.
pub const fn decoded_max_units(byte_len: usize) -> usize {
    byte_len
}

/// Validate a label and decode UTF-8 bytes to UTF-16 code units
/// (`new TextDecoder(label, options).decode(bytes, {stream})`).
pub fn decode_for_label(
    label: &str,
    bytes: &[u8],
    options: TextDecodeOptions,
) -> Result<Vec<u16>, CodecError> {
    validate_label(label)?;
    decode(bytes, options)
}

/// Decode UTF-8 bytes to UTF-16 code units with the platform polyfill semantics.
///
/// Malformed sequences are replaced per the polyfill's scan loop (the offending
/// byte is reprocessed as a new lead), or rejected when `fatal` is set. A
/// leading U+FEFF is removed unless `ignore_bom` is set.
pub fn decode(bytes: &[u8], options: TextDecodeOptions) -> Result<Vec<u16>, CodecError> {
    decode_bounded(bytes, options, decoded_max_units(bytes.len()))
}

/// Bounded counterpart of [`decode`].
///
/// Checks [`TextDecodeOptions::stream`] first, then limits decoded UTF-16
/// output units to `max_output_units` before writing beyond the budget.
pub fn decode_bounded(
    bytes: &[u8],
    options: TextDecodeOptions,
    max_output_units: usize,
) -> Result<Vec<u16>, CodecError> {
    if options.stream {
        return Err(CodecError::StreamingUnsupported);
    }
    // The filter below never grows past the input length, but keep the bound
    // explicit so a future decoder cannot silently exceed it.
    let capacity = bytes.len().min(max_output_units);
    let mut out = Decoder {
        units: Vec::with_capacity(capacity),
        first_unit: true,
        strip_bom: !options.ignore_bom,
        fatal: options.fatal,
        max_units: max_output_units,
    };
    let mut index = 0usize;
    while index < bytes.len() {
        let first = bytes[index];
        index += 1;
        if first < 0x80 {
            out.push_unit(first as u16)?;
            continue;
        }
        let count = match first {
            0xc2..=0xdf => 1usize,
            0xe0..=0xef => 2,
            0xf0..=0xf4 => 3,
            _ => 0,
        };
        if count == 0 {
            out.replace()?;
            continue;
        }
        let mut value = u32::from(first & (0x7f >> (count + 1)));
        let mut valid = true;
        for offset in 0..count {
            let Some(&next) = bytes.get(index) else {
                valid = false;
                break;
            };
            let minimum = if offset == 0 && first == 0xe0 {
                0xa0
            } else if offset == 0 && first == 0xf0 {
                0x90
            } else {
                0x80
            };
            let maximum = if offset == 0 && first == 0xed {
                0x9f
            } else if offset == 0 && first == 0xf4 {
                0x8f
            } else {
                0xbf
            };
            if next < minimum || next > maximum {
                valid = false;
                break;
            }
            index += 1;
            value = (value << 6) | u32::from(next & 0x3f);
        }
        if valid {
            if value <= 0xffff {
                out.push_unit(value as u16)?;
            } else {
                let scalar = value - 0x10000;
                out.push_unit(0xd800 + ((scalar >> 10) as u16))?;
                out.push_unit(0xdc00 + ((scalar & 0x3ff) as u16))?;
            }
        } else {
            out.replace()?;
        }
    }
    Ok(out.units)
}

struct Decoder {
    units: Vec<u16>,
    first_unit: bool,
    strip_bom: bool,
    fatal: bool,
    max_units: usize,
}

impl Decoder {
    fn push_unit(&mut self, unit: u16) -> Result<(), CodecError> {
        let first = self.first_unit;
        self.first_unit = false;
        if first && self.strip_bom && unit == BOM {
            return Ok(());
        }
        if self.units.len() >= self.max_units {
            return Err(CodecError::OutputLimitExceeded {
                limit: self.max_units,
            });
        }
        self.units.push(unit);
        Ok(())
    }

    fn replace(&mut self) -> Result<(), CodecError> {
        if self.fatal {
            return Err(CodecError::InvalidUtf8);
        }
        self.push_unit(REPLACEMENT_CHARACTER)
    }
}

/// Decode one scalar from `input[index..]`, mirroring JavaScript string
/// iteration: paired surrogates form one scalar; any unpaired surrogate is
/// replaced with U+FFFD and consumes one UTF-16 code unit.
fn next_scalar(input: &[u16], index: usize) -> (u32, usize) {
    let unit = input[index];
    if (0xd800..=0xdbff).contains(&unit) {
        if let Some(&low) = input.get(index + 1)
            && (0xdc00..=0xdfff).contains(&low)
        {
            let high = u32::from(unit - 0xd800);
            let low = u32::from(low - 0xdc00);
            return (0x10000 + ((high << 10) | low), 2);
        }
        return (u32::from(REPLACEMENT_CHARACTER), 1);
    }
    if (0xdc00..=0xdfff).contains(&unit) {
        return (u32::from(REPLACEMENT_CHARACTER), 1);
    }
    (u32::from(unit), 1)
}

const fn scalar_width(value: u32) -> usize {
    if value < 0x80 {
        1
    } else if value < 0x800 {
        2
    } else if value < 0x10000 {
        3
    } else {
        4
    }
}

fn push_scalar(out: &mut Vec<u8>, value: u32) {
    let width = scalar_width(value);
    let start = out.len();
    out.resize(start + width, 0);
    write_scalar(value, &mut out[start..]);
}

fn write_scalar(value: u32, destination: &mut [u8]) {
    match scalar_width(value) {
        1 => destination[0] = value as u8,
        2 => {
            destination[0] = 0xc0 | ((value >> 6) as u8);
            destination[1] = 0x80 | ((value & 0x3f) as u8);
        }
        3 => {
            destination[0] = 0xe0 | ((value >> 12) as u8);
            destination[1] = 0x80 | (((value >> 6) & 0x3f) as u8);
            destination[2] = 0x80 | ((value & 0x3f) as u8);
        }
        _ => {
            destination[0] = 0xf0 | ((value >> 18) as u8);
            destination[1] = 0x80 | (((value >> 12) & 0x3f) as u8);
            destination[2] = 0x80 | (((value >> 6) & 0x3f) as u8);
            destination[3] = 0x80 | ((value & 0x3f) as u8);
        }
    }
}

/// ECMAScript `String.prototype.trim` whitespace set.
fn js_trim(label: &str) -> &str {
    label.trim_matches(|c: char| {
        matches!(
            c,
            '\u{0009}'..='\u{000d}'
                | '\u{0020}'
                | '\u{00a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Base64Error;

    #[test]
    fn encode_roundtrips_ascii_and_non_bmp() {
        let units: Vec<u16> = "a🐈bé→".encode_utf16().collect();
        let bytes = encode(&units);
        assert_eq!(bytes, b"a\xf0\x9f\x90\x88b\xc3\xa9\xe2\x86\x92");
        assert_eq!(decode(&bytes, TextDecodeOptions::default()).unwrap(), units);
    }

    #[test]
    fn unpaired_surrogates_become_replacement() {
        assert_eq!(encode(&[0xd800]), vec![0xef, 0xbf, 0xbd]);
        assert_eq!(encode(&[0xdc00]), vec![0xef, 0xbf, 0xbd]);
        assert_eq!(
            encode(&[0xd800, b'x' as u16, 0xd800, 0xdc00]),
            b"\xef\xbf\xbdx\xf0\x90\x80\x80"
        );
    }

    #[test]
    fn encode_into_stops_before_split_or_truncated_scalar() {
        let units: Vec<u16> = "a🐈".encode_utf16().collect();
        let mut destination = [0xaa; 5];
        let result = encode_into(&units, &mut destination[..4]);
        assert_eq!(
            result,
            EncodeInto {
                read: 1,
                written: 1
            }
        );
        assert_eq!(destination, [b'a', 0xaa, 0xaa, 0xaa, 0xaa]);

        let mut destination = [0xaa; 4];
        let result = encode_into(&units, &mut destination);
        assert_eq!(
            result,
            EncodeInto {
                read: 1,
                written: 1
            }
        );
        assert_eq!(&destination[1..], &[0xaa, 0xaa, 0xaa]);

        let mut destination = [0xaa; 2];
        let result = encode_into(&[0xd800], &mut destination);
        assert_eq!(
            result,
            EncodeInto {
                read: 0,
                written: 0
            }
        );
        assert_eq!(destination, [0xaa, 0xaa]);
    }

    #[test]
    fn encode_bounded_checks_budget_before_writing() {
        let units: Vec<u16> = "ab🐈".encode_utf16().collect();
        assert_eq!(encode_bounded(&units, 6).unwrap(), encode(&units));
        let error = encode_bounded(&units, 5).unwrap_err();
        assert_eq!(error, CodecError::OutputLimitExceeded { limit: 5 });
        assert_eq!(error.kind(), "output_limit_exceeded");
        assert_eq!(encode_bounded(&[], 0).unwrap(), Vec::<u8>::new());
    }

    #[test]
    fn labels_match_platform_polyfill() {
        for label in [
            "utf-8",
            "UTF-8",
            "utf8",
            "unicode-1-1-utf-8",
            " Unicode-1-1-UTF-8 ",
            "\u{feff}utf-8\u{feff}",
        ] {
            assert_eq!(validate_label(label), Ok(()), "label={label:?}");
        }
        for label in ["", "utf-16le", "utf-16", "latin1", " utf-8\t\r\n? "] {
            let error = validate_label(label).unwrap_err();
            assert_eq!(error, CodecError::UnsupportedLabel, "label={label:?}");
            assert_eq!(error.kind(), "unsupported_label");
            assert_eq!(error.js_error_name(), Some("RangeError"));
        }
    }

    #[test]
    fn decode_bom_and_fatal_and_stream() {
        let bom = [0xef, 0xbb, 0xbf, b'a'];
        assert_eq!(
            decode(&bom, TextDecodeOptions::default()).unwrap(),
            [b'a' as u16]
        );
        assert_eq!(
            decode(
                &bom,
                TextDecodeOptions {
                    ignore_bom: true,
                    ..Default::default()
                }
            )
            .unwrap(),
            [0xfeff, b'a' as u16]
        );
        let double = [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf];
        assert_eq!(
            decode(&double, TextDecodeOptions::default()).unwrap(),
            [0xfeff]
        );
        let fatal = decode(
            &[0xe2, 0x82],
            TextDecodeOptions {
                fatal: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(fatal, CodecError::InvalidUtf8);
        assert_eq!(fatal.js_error_name(), Some("TypeError"));
        let stream = decode_for_label(
            "invalid-label",
            &[0xff],
            TextDecodeOptions {
                stream: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(stream, CodecError::UnsupportedLabel);
        let stream = decode_for_label(
            "utf-8",
            &[0xff],
            TextDecodeOptions {
                stream: true,
                fatal: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(stream, CodecError::StreamingUnsupported);
        assert_eq!(stream.kind(), "stream_unsupported");
        assert_eq!(stream.js_error_name(), Some("TypeError"));
    }

    #[test]
    fn malformed_sequences_follow_polyfill_scan() {
        let cases: [(&[u8], &[u16]); 6] = [
            (&[0x80], &[0xfffd]),
            (&[0xed, 0xa0, 0x80], &[0xfffd, 0xfffd, 0xfffd]),
            (&[0xe1, 0x80, b'A'], &[0xfffd, b'A' as u16]),
            (&[0xf0, 0x80, 0x80, 0x80], &[0xfffd; 4]),
            (&[0xe0, 0xa0, 0x80], &[0x0800]),
            (&[0xf4, 0x8f, 0xbf, 0xbf], &[0xdbff, 0xdfff]),
        ];
        for (bytes, expected) in cases {
            assert_eq!(
                decode(bytes, TextDecodeOptions::default()).unwrap(),
                expected,
                "bytes={bytes:?}"
            );
        }
    }

    #[test]
    fn decode_bounded_counts_stripped_bom_and_errors() {
        let bom = [0xef, 0xbb, 0xbf, b'a'];
        assert_eq!(
            decode_bounded(&bom, TextDecodeOptions::default(), 1).unwrap(),
            [b'a' as u16]
        );
        let error = decode_bounded(&bom, TextDecodeOptions::default(), 0).unwrap_err();
        assert_eq!(error.kind(), "output_limit_exceeded");
        let ignored = TextDecodeOptions {
            ignore_bom: true,
            ..Default::default()
        };
        let error = decode_bounded(&bom, ignored, 1).unwrap_err();
        assert_eq!(error, CodecError::OutputLimitExceeded { limit: 1 });
    }

    #[test]
    fn base64_error_kind_and_mapping() {
        let error = CodecError::InvalidBase64(Base64Error::InvalidCharacter);
        assert_eq!(error.kind(), "base64_invalid_character");
        assert_eq!(error.js_error_name(), None);
    }

    #[test]
    fn large_roundtrip_and_bounds() {
        let unit = "音乐🐈".encode_utf16().collect::<Vec<_>>();
        let units = unit.repeat(32 * 1024);
        let bytes = encode(&units);
        let decoded = decode(&bytes, TextDecodeOptions::default()).unwrap();
        assert_eq!(decoded, units);
        assert_eq!(decoded_max_units(bytes.len()), bytes.len());
    }
}
