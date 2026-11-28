/// Time-based one-time passwords (RFC 6238), in pure Dart, for the built-in authenticator.
///
/// Works offline: a code depends only on the shared secret and the phone's clock.
library;

import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;

enum OtpAlgorithm {
  sha1('SHA1'),
  sha256('SHA256'),
  sha512('SHA512');

  const OtpAlgorithm(this.label);

  final String label;

  crypto.Hash get hash => switch (this) {
    OtpAlgorithm.sha1 => crypto.sha1,
    OtpAlgorithm.sha256 => crypto.sha256,
    OtpAlgorithm.sha512 => crypto.sha512,
  };

  static OtpAlgorithm? parse(String? value) {
    final v = (value ?? 'SHA1').toUpperCase().replaceAll('-', '');
    for (final a in values) {
      if (a.label == v) return a;
    }
    return null;
  }
}

class OtpFormatException implements Exception {
  OtpFormatException(this.message);

  final String message;

  @override
  String toString() => message;
}

const _alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/// Normalises a setup key as people type or paste it: no spaces, dashes or padding, upper case.
String normaliseSecret(String input) => input.replaceAll(RegExp(r'[\s\-=]'), '').toUpperCase();

/// Decodes RFC 4648 base32 (the format of authenticator setup keys).
Uint8List base32Decode(String input) {
  final s = normaliseSecret(input);
  final out = BytesBuilder();
  var buffer = 0;
  var bits = 0;
  for (final ch in s.split('')) {
    final v = _alphabet.indexOf(ch);
    if (v < 0) {
      throw OtpFormatException('The setup key has a character that is not allowed: "$ch".');
    }
    buffer = (buffer << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.addByte((buffer >> bits) & 0xff);
    }
    buffer &= (1 << bits) - 1;
  }
  return out.toBytes();
}

/// HOTP (RFC 4226) for one counter value.
String hotp(
  List<int> key,
  int counter, {
  int digits = 6,
  OtpAlgorithm algorithm = OtpAlgorithm.sha1,
}) {
  final message = Uint8List(8);
  var c = counter;
  for (var i = 7; i >= 0; i--) {
    message[i] = c & 0xff;
    c >>= 8;
  }
  final h = crypto.Hmac(algorithm.hash, key).convert(message).bytes;
  final offset = h[h.length - 1] & 0x0f;
  final binary =
      ((h[offset] & 0x7f) << 24) |
      ((h[offset + 1] & 0xff) << 16) |
      ((h[offset + 2] & 0xff) << 8) |
      (h[offset + 3] & 0xff);
  var modulo = 1;
  for (var i = 0; i < digits; i++) {
    modulo *= 10;
  }
  return (binary % modulo).toString().padLeft(digits, '0');
}

/// TOTP (RFC 6238) at [unixSeconds].
String totp(
  List<int> key,
  int unixSeconds, {
  int digits = 6,
  int period = 30,
  OtpAlgorithm algorithm = OtpAlgorithm.sha1,
}) => hotp(key, unixSeconds ~/ period, digits: digits, algorithm: algorithm);

/// "123 456", "1234 5678": easier to read off the screen.
String formatCode(String code) {
  if (code.length < 6) return code;
  final split = code.length ~/ 2;
  return '${code.substring(0, split)} ${code.substring(split)}';
}

/// One of the person's own accounts in the authenticator.
class TotpAccount {
  TotpAccount({
    required this.id,
    required this.issuer,
    required this.label,
    required String secret,
    this.digits = 6,
    this.period = 30,
    this.algorithm = OtpAlgorithm.sha1,
  }) : secret = normaliseSecret(secret) {
    _key = base32Decode(this.secret);
  }

  factory TotpAccount.fromJson(Map<String, dynamic> j) => TotpAccount(
    id: j['id'] as String,
    issuer: j['issuer'] as String? ?? '',
    label: j['label'] as String? ?? '',
    secret: j['secret'] as String,
    digits: (j['digits'] as num? ?? 6).toInt(),
    period: (j['period'] as num? ?? 30).toInt(),
    algorithm: OtpAlgorithm.parse(j['algorithm'] as String?) ?? OtpAlgorithm.sha1,
  );

  final String id;
  final String issuer;
  final String label;

  /// Base32, normalised. Kept only in the phone's secure storage.
  final String secret;
  final int digits;
  final int period;
  final OtpAlgorithm algorithm;
  late final Uint8List _key;

  Map<String, dynamic> toJson() => {
    'id': id,
    'issuer': issuer,
    'label': label,
    'secret': secret,
    'digits': digits,
    'period': period,
    'algorithm': algorithm.label,
  };

  String codeAt(DateTime time) => totp(
    _key,
    time.millisecondsSinceEpoch ~/ 1000,
    digits: digits,
    period: period,
    algorithm: algorithm,
  );

  /// Seconds until the code changes.
  int secondsLeft(DateTime time) => period - (time.millisecondsSinceEpoch ~/ 1000) % period;

  bool sameAs(TotpAccount other) =>
      secret == other.secret && issuer == other.issuer && label == other.label;
}

/// Checks a setup key and returns it normalised.
String validateSecret(String input) {
  final s = normaliseSecret(input);
  if (s.isEmpty) throw OtpFormatException('Enter the setup key.');
  final bytes = base32Decode(s);
  if (bytes.length < 10) throw OtpFormatException('That setup key is too short.');
  return s;
}

/// Parses `otpauth://totp/Issuer:account?secret=...&issuer=...&digits=6&period=30&algorithm=SHA1`.
TotpAccount parseOtpauthUri(String input, {required String id}) {
  final uri = Uri.tryParse(input.trim());
  if (uri == null || uri.scheme.toLowerCase() != 'otpauth') {
    throw OtpFormatException('That is not an otpauth:// link.');
  }
  final type = uri.host.toLowerCase();
  if (type == 'hotp') {
    throw OtpFormatException(
      "Counter-based (HOTP) codes aren't supported. Ask for a time-based (TOTP) code instead.",
    );
  }
  if (type != 'totp') throw OtpFormatException('That is not a TOTP link.');
  final params = uri.queryParameters;
  final secret = validateSecret(params['secret'] ?? '');

  var label = uri.path.startsWith('/') ? uri.path.substring(1) : uri.path;
  label = Uri.decodeComponent(label).trim();
  var issuer = '';
  final colon = label.indexOf(':');
  if (colon >= 0) {
    issuer = label.substring(0, colon).trim();
    label = label.substring(colon + 1).trim();
  }
  final issuerParam = params['issuer']?.trim();
  if (issuerParam != null && issuerParam.isNotEmpty) issuer = issuerParam;

  final digits = int.tryParse(params['digits'] ?? '6');
  if (digits == null || digits < 6 || digits > 8) {
    throw OtpFormatException('Codes must have 6 to 8 digits.');
  }
  final period = int.tryParse(params['period'] ?? '30');
  if (period == null || period < 5 || period > 300) {
    throw OtpFormatException('The code period must be between 5 and 300 seconds.');
  }
  final algorithm = OtpAlgorithm.parse(params['algorithm']);
  if (algorithm == null) {
    throw OtpFormatException('The algorithm must be SHA1, SHA256 or SHA512.');
  }
  if (label.isEmpty && issuer.isEmpty) label = 'Account';
  return TotpAccount(
    id: id,
    issuer: issuer,
    label: label,
    secret: secret,
    digits: digits,
    period: period,
    algorithm: algorithm,
  );
}
