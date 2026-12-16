//! Pure, bounded codec primitives shared by the BiliMusic plugin platform.
//!
//! The crate has no FFI, no runtime state and no build script. It mirrors the
//! observable `TextEncoder`/`TextDecoder` behavior of the plugin platform
//! (`packages/plugin-platform/src/platform.ts`, generated into
//! `packages/plugin-platform/platform.js`) and the standard Base64 rules
//! used by the SDK byte payloads. JavaScript wrappers keep the Web API error
//! types; this crate exposes stable [`CodecError::kind`] values that both the
//! host and conformance fixtures can assert.
//!
//! # Bounds
//!
//! Every allocation can be bounded by the caller:
//! * [`text::encode_into`] writes into a caller-owned buffer without allocating.
//! * [`text::encode_bounded`] / [`text::decode_bounded`] reject output that
//!   would exceed an explicit limit before growing past it.
//! * [`base64::encode_into`] / [`base64::decode_bounded`] do the same for
//!   Base64. [`base64::encoded_len`] lets the host check the exact output size
//!   before calling [`base64::encode`].
//! * [`text::decoded_max_units`] and [`base64::decoded_max_len`] let the host
//!   pre-compute allocation ceilings from input lengths.

#![forbid(unsafe_code)]
#![deny(missing_docs)]

use std::fmt;

pub mod base64;
pub mod text;

pub use text::{EncodeInto, TextDecodeOptions};

/// Stable error kinds exported to TypeScript and conformance fixtures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type, serde::Serialize))]
#[cfg_attr(feature = "specta", serde(rename_all = "snake_case"))]
pub enum CodecErrorKind {
    /// `TextDecoder` label is not a supported UTF-8 alias.
    UnsupportedLabel,
    /// `TextDecoder.decode` requested streaming mode, which is unsupported.
    #[cfg_attr(feature = "specta", serde(rename = "stream_unsupported"))]
    StreamingUnsupported,
    /// Malformed UTF-8 was rejected with `fatal: true`.
    InvalidUtf8,
    /// Base64 input length is not a multiple of four.
    Base64InvalidLength,
    /// Base64 input contains a character outside the standard alphabet.
    Base64InvalidCharacter,
    /// Base64 `=` padding appears outside the final one or two positions.
    Base64InvalidPadding,
    /// Base64 input sets non-zero padding bits in the final quantum.
    Base64NonCanonicalPadding,
    /// Output exceeded the caller-provided byte or code-unit budget.
    OutputLimitExceeded,
    /// A fixed destination buffer is smaller than the required output.
    OutputTooSmall,
}

impl CodecErrorKind {
    /// Stable snake_case identifier shared with TypeScript and fixtures.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedLabel => "unsupported_label",
            Self::StreamingUnsupported => "stream_unsupported",
            Self::InvalidUtf8 => "invalid_utf8",
            Self::Base64InvalidLength => "base64_invalid_length",
            Self::Base64InvalidCharacter => "base64_invalid_character",
            Self::Base64InvalidPadding => "base64_invalid_padding",
            Self::Base64NonCanonicalPadding => "base64_non_canonical_padding",
            Self::OutputLimitExceeded => "output_limit_exceeded",
            Self::OutputTooSmall => "output_too_small",
        }
    }
}

/// Errors returned by text and Base64 helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type, serde::Serialize))]
#[cfg_attr(feature = "specta", serde(rename_all = "snake_case"))]
pub enum CodecError {
    /// A `TextDecoder` label other than the supported UTF-8 aliases.
    UnsupportedLabel,
    /// `TextDecoder.decode` was asked for `stream: true`.
    #[cfg_attr(feature = "specta", serde(rename = "stream_unsupported"))]
    StreamingUnsupported,
    /// Malformed UTF-8 with `fatal: true`.
    InvalidUtf8,
    /// A standard Base64 encoding error.
    InvalidBase64(Base64Error),
    /// Output would exceed a caller-provided budget.
    OutputLimitExceeded {
        /// The maximum output size allowed by the caller.
        #[cfg_attr(feature = "specta", specta(type = u32))]
        limit: usize,
    },
    /// A fixed destination buffer is smaller than the required output.
    OutputTooSmall {
        /// Number of bytes required to hold the complete output.
        #[cfg_attr(feature = "specta", specta(type = u32))]
        required: usize,
        /// Number of bytes available in the caller's destination buffer.
        #[cfg_attr(feature = "specta", specta(type = u32))]
        available: usize,
    },
}

/// Standard Base64 failures. Base64 is padded RFC 4648 standard alphabet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type, serde::Serialize))]
#[cfg_attr(feature = "specta", serde(rename = "CodecBase64Error"))]
#[cfg_attr(feature = "specta", serde(rename_all = "snake_case"))]
pub enum Base64Error {
    /// Input length is not a multiple of four.
    InvalidLength,
    /// Input contains a character outside `A-Z a-z 0-9 + / =`.
    InvalidCharacter,
    /// `=` appears outside the final one or two positions.
    InvalidPadding,
    /// Non-zero padding bits are present in a padded quantum.
    NonCanonicalPadding,
}

impl CodecError {
    /// Stable kind enum shared with the TypeScript contract.
    pub const fn kind_enum(&self) -> CodecErrorKind {
        match self {
            Self::UnsupportedLabel => CodecErrorKind::UnsupportedLabel,
            Self::StreamingUnsupported => CodecErrorKind::StreamingUnsupported,
            Self::InvalidUtf8 => CodecErrorKind::InvalidUtf8,
            Self::InvalidBase64(Base64Error::InvalidLength) => CodecErrorKind::Base64InvalidLength,
            Self::InvalidBase64(Base64Error::InvalidCharacter) => {
                CodecErrorKind::Base64InvalidCharacter
            }
            Self::InvalidBase64(Base64Error::InvalidPadding) => {
                CodecErrorKind::Base64InvalidPadding
            }
            Self::InvalidBase64(Base64Error::NonCanonicalPadding) => {
                CodecErrorKind::Base64NonCanonicalPadding
            }
            Self::OutputLimitExceeded { .. } => CodecErrorKind::OutputLimitExceeded,
            Self::OutputTooSmall { .. } => CodecErrorKind::OutputTooSmall,
        }
    }

    /// Stable identifier shared with conformance fixtures and host diagnostics.
    pub const fn kind(&self) -> &'static str {
        self.kind_enum().as_str()
    }

    /// Plugin SDK error code for failures surfaced through SDK byte payloads.
    pub const fn sdk_error_code(&self) -> Option<&'static str> {
        match self {
            Self::InvalidBase64(_) => Some("invalid_argument"),
            _ => None,
        }
    }

    /// JavaScript error class the Web API layer throws for this error, if any.
    ///
    /// Base64 failures are surfaced by the SDK as `invalid_argument` plugin
    /// errors rather than a Web API exception, so they return `None`.
    pub const fn js_error_name(&self) -> Option<&'static str> {
        match self {
            Self::UnsupportedLabel => Some("RangeError"),
            Self::StreamingUnsupported | Self::InvalidUtf8 => Some("TypeError"),
            Self::InvalidBase64(_)
            | Self::OutputLimitExceeded { .. }
            | Self::OutputTooSmall { .. } => None,
        }
    }
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedLabel => f.write_str("Unsupported TextDecoder label"),
            Self::StreamingUnsupported => f.write_str("Streaming text decoding is unavailable"),
            Self::InvalidUtf8 => f.write_str("Invalid UTF-8 input"),
            Self::InvalidBase64(error) => write!(f, "Invalid Base64 input: {error:?}"),
            Self::OutputLimitExceeded { limit } => {
                write!(f, "Codec output exceeds the {limit}-byte limit")
            }
            Self::OutputTooSmall {
                required,
                available,
            } => write!(
                f,
                "Codec destination too small: need {required} bytes, have {available}"
            ),
        }
    }
}

impl std::error::Error for CodecError {}

impl fmt::Display for Base64Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLength => f.write_str("Base64 input length is not a multiple of four"),
            Self::InvalidCharacter => f.write_str("Base64 input contains an invalid character"),
            Self::InvalidPadding => f.write_str("Base64 padding is in an invalid position"),
            Self::NonCanonicalPadding => f.write_str("Base64 input has non-zero padding bits"),
        }
    }
}

impl std::error::Error for Base64Error {}

impl From<Base64Error> for CodecError {
    fn from(value: Base64Error) -> Self {
        Self::InvalidBase64(value)
    }
}
