//! Standard padded Base64 (RFC 4648 section 4) without external crates.
//!
//! Encoding matches `encodeBytes` in `packages/plugin-sdk/src/sdk.mts`.
//! Decoding is strict: length must be a multiple of four, `=` may only appear
//! in the final one or two positions, characters outside the standard alphabet
//! are rejected (including whitespace), and pad bits must be zero.

use crate::{Base64Error, CodecError};

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ENCODE: [char; 64] = [
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S',
    'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
    'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', '0', '1', '2', '3', '4',
    '5', '6', '7', '8', '9', '+', '/',
];

/// Exact encoded length for `byte_len` input bytes, or `None` on overflow.
pub fn encoded_len(byte_len: usize) -> Option<usize> {
    if byte_len > usize::MAX - 2 {
        return None;
    }
    byte_len.div_ceil(3).checked_mul(4)
}

/// Upper bound on decoded bytes for a valid encoding of `encoded_len` chars,
/// or `None` if `encoded_len` is not a multiple of four.
pub fn decoded_max_len(encoded_len: usize) -> Option<usize> {
    if !encoded_len.is_multiple_of(4) {
        return None;
    }
    (encoded_len / 4).checked_mul(3)
}

/// Encode bytes using standard Base64 with `=` padding.
pub fn encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(encoded_len(input.len()).unwrap_or(0));
    let (chunks, remainder) = input.as_chunks::<3>();
    for chunk in chunks {
        let value = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out.push(ENCODE[((value >> 18) & 63) as usize]);
        out.push(ENCODE[((value >> 12) & 63) as usize]);
        out.push(ENCODE[((value >> 6) & 63) as usize]);
        out.push(ENCODE[(value & 63) as usize]);
    }
    match remainder.len() {
        1 => {
            let value = u32::from(remainder[0]);
            out.push(ENCODE[((value >> 2) & 63) as usize]);
            out.push(ENCODE[((value & 3) << 4) as usize]);
            out.push('=');
            out.push('=');
        }
        2 => {
            let value = (u32::from(remainder[0]) << 8) | u32::from(remainder[1]);
            out.push(ENCODE[((value >> 10) & 63) as usize]);
            out.push(ENCODE[((value >> 4) & 63) as usize]);
            out.push(ENCODE[((value & 15) << 2) as usize]);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// Encode into a fixed output buffer, returning the exact number of bytes written.
///
/// Returns [`CodecError::OutputTooSmall`] without writing when the buffer
/// cannot hold the complete encoding.
pub fn encode_into(input: &[u8], output: &mut [u8]) -> Result<usize, CodecError> {
    let required =
        encoded_len(input.len()).ok_or(CodecError::OutputLimitExceeded { limit: usize::MAX })?;
    if output.len() < required {
        return Err(CodecError::OutputTooSmall {
            required,
            available: output.len(),
        });
    }
    let mut written = 0usize;
    let (chunks, remainder) = input.as_chunks::<3>();
    for chunk in chunks {
        let value = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        output[written] = ALPHABET[((value >> 18) & 63) as usize];
        output[written + 1] = ALPHABET[((value >> 12) & 63) as usize];
        output[written + 2] = ALPHABET[((value >> 6) & 63) as usize];
        output[written + 3] = ALPHABET[(value & 63) as usize];
        written += 4;
    }
    match remainder.len() {
        1 => {
            let value = u32::from(remainder[0]);
            output[written] = ALPHABET[((value >> 2) & 63) as usize];
            output[written + 1] = ALPHABET[((value & 3) << 4) as usize];
            output[written + 2] = b'=';
            output[written + 3] = b'=';
            written += 4;
        }
        2 => {
            let value = (u32::from(remainder[0]) << 8) | u32::from(remainder[1]);
            output[written] = ALPHABET[((value >> 10) & 63) as usize];
            output[written + 1] = ALPHABET[((value >> 4) & 63) as usize];
            output[written + 2] = ALPHABET[((value & 15) << 2) as usize];
            output[written + 3] = b'=';
            written += 4;
        }
        _ => {}
    }
    Ok(written)
}

/// Encode bytes after checking the exact output size against `max_output_bytes`.
pub fn encode_bounded(input: &[u8], max_output_bytes: usize) -> Result<String, CodecError> {
    let required = encoded_len(input.len()).ok_or(CodecError::OutputLimitExceeded {
        limit: max_output_bytes,
    })?;
    if required > max_output_bytes {
        return Err(CodecError::OutputLimitExceeded {
            limit: max_output_bytes,
        });
    }
    Ok(encode(input))
}

/// Strictly decode standard padded Base64.
pub fn decode(input: &str) -> Result<Vec<u8>, CodecError> {
    decode_impl(input, usize::MAX)
}

/// Strictly decode Base64 with a limit on decoded output bytes.
///
/// The decoded size is computed before allocating and rejected with
/// [`CodecError::OutputLimitExceeded`] when it exceeds `max_output_bytes`.
pub fn decode_bounded(input: &str, max_output_bytes: usize) -> Result<Vec<u8>, CodecError> {
    decode_impl(input, max_output_bytes)
}

fn decode_impl(input: &str, max_output_bytes: usize) -> Result<Vec<u8>, CodecError> {
    let bytes = input.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err(Base64Error::InvalidLength.into());
    }
    let groups = bytes.len() / 4;
    let mut expected = groups
        .checked_mul(3)
        .ok_or(CodecError::OutputLimitExceeded {
            limit: max_output_bytes,
        })?;
    if !bytes.is_empty() {
        let last = bytes.len() - 1;
        if bytes[last] == b'=' {
            expected -= if bytes[last - 1] == b'=' { 2 } else { 1 };
        }
    }
    if expected > max_output_bytes {
        return Err(CodecError::OutputLimitExceeded {
            limit: max_output_bytes,
        });
    }
    let mut out = Vec::with_capacity(expected);
    let mut index = 0usize;
    while index < bytes.len() {
        let last_chunk = index + 4 == bytes.len();
        if !last_chunk {
            if bytes[index..index + 4].contains(&b'=') {
                return Err(Base64Error::InvalidPadding.into());
            }
            let c0 = decode_char(bytes[index]).ok_or(Base64Error::InvalidCharacter)?;
            let c1 = decode_char(bytes[index + 1]).ok_or(Base64Error::InvalidCharacter)?;
            let c2 = decode_char(bytes[index + 2]).ok_or(Base64Error::InvalidCharacter)?;
            let c3 = decode_char(bytes[index + 3]).ok_or(Base64Error::InvalidCharacter)?;
            out.push((c0 << 2) | (c1 >> 4));
            out.push((c1 << 4) | (c2 >> 2));
            out.push((c2 << 6) | c3);
        } else {
            let b2 = bytes[index + 2];
            let b3 = bytes[index + 3];
            let c0 = decode_char(bytes[index]).ok_or(base64_or_padding(bytes[index]))?;
            let c1 = decode_char(bytes[index + 1]).ok_or(base64_or_padding(bytes[index + 1]))?;
            if b2 == b'=' {
                if b3 != b'=' {
                    return Err(Base64Error::InvalidPadding.into());
                }
                if c1 & 0x0f != 0 {
                    return Err(Base64Error::NonCanonicalPadding.into());
                }
                out.push((c0 << 2) | (c1 >> 4));
            } else if b3 == b'=' {
                let c2 = decode_char(b2).ok_or(base64_or_padding(b2))?;
                if c2 & 0x03 != 0 {
                    return Err(Base64Error::NonCanonicalPadding.into());
                }
                out.push((c0 << 2) | (c1 >> 4));
                out.push((c1 << 4) | (c2 >> 2));
            } else {
                let c2 = decode_char(b2).ok_or(base64_or_padding(b2))?;
                let c3 = decode_char(b3).ok_or(base64_or_padding(b3))?;
                out.push((c0 << 2) | (c1 >> 4));
                out.push((c1 << 4) | (c2 >> 2));
                out.push((c2 << 6) | c3);
            }
        }
        index += 4;
    }
    Ok(out)
}

fn base64_or_padding(byte: u8) -> CodecError {
    if byte == b'=' {
        Base64Error::InvalidPadding.into()
    } else {
        Base64Error::InvalidCharacter.into()
    }
}

fn decode_char(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc4648_vectors() {
        let cases: [(&[u8], &str); 7] = [
            (b"", ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
        ];
        for (input, encoded) in cases {
            assert_eq!(encode(input), encoded);
            assert_eq!(decode(encoded).unwrap(), input);
            let mut buffer = vec![0xff; encoded.len() + 2];
            let written = encode_into(input, &mut buffer).unwrap();
            assert_eq!(written, encoded.len());
            assert_eq!(&buffer[..written], encoded.as_bytes());
            assert_eq!(&buffer[written..], &[0xff, 0xff]);
        }
    }

    #[test]
    fn rejects_malformed_encodings() {
        let cases = [
            ("A", "base64_invalid_length"),
            ("AAA", "base64_invalid_length"),
            ("AAAAA", "base64_invalid_length"),
            ("AA!A", "base64_invalid_character"),
            ("AA A", "base64_invalid_character"),
            ("AA==AAAA", "base64_invalid_padding"),
            ("====", "base64_invalid_padding"),
            ("A===", "base64_invalid_padding"),
            ("AA=A", "base64_invalid_padding"),
            ("AB==", "base64_non_canonical_padding"),
            ("AAB=", "base64_non_canonical_padding"),
        ];
        for (input, kind) in cases {
            let error = decode(input).unwrap_err();
            assert_eq!(error.kind(), kind, "input={input:?}");
        }
    }

    #[test]
    fn large_roundtrip_and_bounded_limit() {
        let data: Vec<u8> = (0..=255).cycle().take(1024 * 1024).collect();
        let encoded = encode(&data);
        assert_eq!(encoded.len(), encoded_len(data.len()).unwrap());
        assert_eq!(decode(&encoded).unwrap(), data);
        assert_eq!(decode_bounded(&encoded, data.len()).unwrap(), data);
        let error = decode_bounded(&encoded, data.len() - 1).unwrap_err();
        assert_eq!(error.kind(), "output_limit_exceeded");
    }

    #[test]
    fn bounded_and_fixed_buffers() {
        assert_eq!(encoded_len(0), Some(0));
        assert_eq!(encoded_len(3), Some(4));
        assert_eq!(decoded_max_len(4), Some(3));
        assert_eq!(decoded_max_len(3), None);
        assert_eq!(decode_bounded("AA==", 1).unwrap(), vec![0]);
        assert_eq!(
            decode_bounded("AA==", 0).unwrap_err().kind(),
            "output_limit_exceeded"
        );
        assert_eq!(
            encode_bounded(b"ab", 3).unwrap_err().kind(),
            "output_limit_exceeded"
        );
        let mut small = [0u8; 3];
        let error = encode_into(b"ab", &mut small).unwrap_err();
        assert_eq!(
            error,
            CodecError::OutputTooSmall {
                required: 4,
                available: 3
            }
        );
        assert_eq!(&small, &[0, 0, 0]);
    }
}
