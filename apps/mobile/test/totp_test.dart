import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:identity_guard/core/totp.dart';

// RFC 6238 appendix B seeds.
final seed1 = utf8.encode('12345678901234567890');
final seed256 = utf8.encode('12345678901234567890123456789012');
final seed512 = utf8.encode('1234567890123456789012345678901234567890123456789012345678901234');

/// RFC 6238 appendix B: time → (SHA1, SHA256, SHA512), 8 digits.
const vectors = {
  59: ('94287082', '46119246', '90693936'),
  1111111109: ('07081804', '68084774', '25091201'),
  1111111111: ('14050471', '67062674', '99943326'),
  1234567890: ('89005924', '91819424', '93441116'),
  2000000000: ('69279037', '90698825', '38618901'),
  20000000000: ('65353130', '77737706', '47863826'),
};

void main() {
  group('RFC 6238 test vectors', () {
    for (final MapEntry(key: time, value: codes) in vectors.entries) {
      test('T = $time', () {
        expect(totp(seed1, time, digits: 8), codes.$1);
        expect(totp(seed256, time, digits: 8, algorithm: OtpAlgorithm.sha256), codes.$2);
        expect(totp(seed512, time, digits: 8, algorithm: OtpAlgorithm.sha512), codes.$3);
      });
    }

    test('the named examples', () {
      expect(totp(seed1, 59, digits: 8), '94287082');
      expect(totp(seed1, 1111111109, digits: 8), '07081804');
    });

    test('6-digit codes are the last six digits', () {
      expect(totp(seed1, 59), '287082');
      expect(totp(seed1, 1111111109), '081804');
    });
  });

  test('RFC 4226 HOTP vectors', () {
    const expected = ['755224', '287082', '359152', '969429', '338314'];
    for (var i = 0; i < expected.length; i++) {
      expect(hotp(seed1, i), expected[i]);
    }
  });

  group('base32', () {
    test('decodes RFC 4648 examples', () {
      expect(utf8.decode(base32Decode('MZXW6YQ=')), 'foob');
      expect(utf8.decode(base32Decode('MZXW6YTBOI======')), 'foobar');
      expect(base32Decode(''), isEmpty);
    });

    test('accepts keys as people type them', () {
      expect(base32Decode('gezd gnbv gy3t qojq-gezd gnbv gy3t qojq'), seed1);
    });

    test('rejects characters outside the alphabet', () {
      expect(() => base32Decode('ABC1'), throwsA(isA<OtpFormatException>()));
    });
  });

  group('otpauth links', () {
    test('reads every parameter', () {
      final a = parseOtpauthUri(
        'otpauth://totp/ACME%20Co:ama@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
        '&issuer=ACME%20Co&digits=8&period=60&algorithm=SHA256',
        id: 'a1',
      );
      expect(a.issuer, 'ACME Co');
      expect(a.label, 'ama@example.com');
      expect(a.digits, 8);
      expect(a.period, 60);
      expect(a.algorithm, OtpAlgorithm.sha256);
      expect(a.secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    });

    test('defaults to 6 digits, 30 seconds, SHA1; issuer from the label', () {
      final a = parseOtpauthUri(
        'otpauth://totp/GitHub:ama?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        id: 'a1',
      );
      expect(a.issuer, 'GitHub');
      expect(a.label, 'ama');
      expect(a.digits, 6);
      expect(a.period, 30);
      expect(a.algorithm, OtpAlgorithm.sha1);
      expect(a.codeAt(DateTime.fromMillisecondsSinceEpoch(59000, isUtc: true)), '287082');
    });

    test('rejects what it cannot use', () {
      void bad(String uri) =>
          expect(() => parseOtpauthUri(uri, id: 'x'), throwsA(isA<OtpFormatException>()));
      bad('https://example.com');
      bad('otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&counter=1');
      bad('otpauth://totp/x');
      bad('otpauth://totp/x?secret=GEZDGNBV');
      bad('otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=MD5');
      bad('otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=4');
    });
  });

  test('countdown and formatting', () {
    final a = TotpAccount(id: 'a', issuer: '', label: 'x', secret: 'GEZDGNBVGY3TQOJQ');
    expect(a.secondsLeft(DateTime.fromMillisecondsSinceEpoch(59000)), 1);
    expect(a.secondsLeft(DateTime.fromMillisecondsSinceEpoch(60000)), 30);
    expect(formatCode('287082'), '287 082');
    expect(formatCode('94287082'), '9428 7082');
  });

  test('accounts round-trip through JSON', () {
    final a = TotpAccount(
      id: 'a',
      issuer: 'ACME',
      label: 'ama',
      secret: 'gezd gnbv gy3t qojq',
      digits: 8,
      algorithm: OtpAlgorithm.sha512,
    );
    final b = TotpAccount.fromJson(jsonDecode(jsonEncode(a.toJson())) as Map<String, dynamic>);
    expect(b.secret, 'GEZDGNBVGY3TQOJQ');
    expect(b.digits, 8);
    expect(b.algorithm, OtpAlgorithm.sha512);
    expect(b.sameAs(a), isTrue);
  });
}
