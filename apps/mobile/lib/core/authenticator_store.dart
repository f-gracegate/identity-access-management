import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import 'totp.dart';

/// The authenticator's accounts. Secrets are kept only in secure storage (Keychain, readable
/// while the phone is unlocked and never restored onto another device; Android Keystore), never
/// in plain preferences, never sent to the server.
///
/// Accounts belong to the person, not to the console session: signing out keeps them.
class AuthenticatorStore extends ChangeNotifier {
  AuthenticatorStore(this._store, {DateTime Function()? clock}) : now = clock ?? DateTime.now;

  static const storageKey = 'authenticator_accounts';

  final TokenStore _store;

  /// The phone's clock. Replaceable in tests so codes are predictable.
  final DateTime Function() now;
  List<TotpAccount> accounts = [];
  bool loaded = false;

  Future<void> load() async {
    try {
      final raw = await _store.read(storageKey);
      if (raw != null) {
        accounts = (jsonDecode(raw) as List)
            .cast<Map<String, dynamic>>()
            .map(TotpAccount.fromJson)
            .toList();
      }
    } catch (_) {
      // Unreadable storage: show an empty list rather than crash. Nothing is overwritten until
      // the person adds an account.
      accounts = [];
    }
    loaded = true;
    notifyListeners();
  }

  /// A random id for a new account.
  static String newId() {
    final r = Random.secure();
    return List.generate(16, (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
  }

  Future<void> add(TotpAccount account) async {
    if (accounts.any((a) => a.sameAs(account))) {
      throw OtpFormatException('This account is already in the authenticator.');
    }
    await _save([...accounts, account]);
  }

  Future<void> remove(String id) => _save(accounts.where((a) => a.id != id).toList());

  Future<void> _save(List<TotpAccount> next) async {
    await _store.write(storageKey, jsonEncode([for (final a in next) a.toJson()]));
    accounts = next;
    notifyListeners();
  }
}
