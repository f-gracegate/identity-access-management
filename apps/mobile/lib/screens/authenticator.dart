import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../core/authenticator_store.dart';
import '../core/totp.dart';
import '../core/ui.dart';

/// A built-in authenticator for the person's own accounts. Works offline.
class AuthenticatorScreen extends StatefulWidget {
  const AuthenticatorScreen({super.key, required this.store});

  final AuthenticatorStore store;

  @override
  State<AuthenticatorScreen> createState() => _AuthenticatorScreenState();
}

class _AuthenticatorScreenState extends State<AuthenticatorScreen> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _add() async {
    final added = await Navigator.of(context)
        .push<bool>(MaterialPageRoute(builder: (_) => AddAccountScreen(store: widget.store)));
    if (added == true && mounted) showMessage(context, 'Account added.');
  }

  Future<void> _delete(TotpAccount a) async {
    final name = a.issuer.isEmpty ? a.label : '${a.issuer} (${a.label})';
    final ok = await confirmDialog(
      context,
      title: 'Remove $name?',
      message:
          "Its codes will no longer be shown here. Make sure you can still sign in to it another "
          'way (another authenticator or recovery codes) before removing it.',
      confirmLabel: 'Remove',
      confirmKey: const Key('confirm-delete'),
      destructive: true,
    );
    if (!ok) return;
    await widget.store.remove(a.id);
    if (mounted) showMessage(context, 'Account removed.');
  }

  Future<void> _copy(String code) async {
    await Clipboard.setData(ClipboardData(text: code));
    if (mounted) showMessage(context, 'Code copied.');
  }

  @override
  Widget build(BuildContext context) {
    final store = widget.store;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Authenticator'),
        actions: [
          IconButton(
            key: const Key('add-account'),
            tooltip: 'Add account',
            icon: const Icon(Icons.add),
            onPressed: _add,
          ),
        ],
      ),
      body: ListenableBuilder(
        listenable: store,
        builder: (context, _) {
          if (!store.loaded) return const Center(child: CircularProgressIndicator());
          if (store.accounts.isEmpty) {
            return ListView(
              padding: const EdgeInsets.all(24),
              children: [
                const SizedBox(height: 32),
                Icon(Icons.pin_outlined, size: 40, color: Theme.of(context).colorScheme.outline),
                const SizedBox(height: 12),
                Text(
                  'No accounts yet',
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.titleMedium,
                ),
                const SizedBox(height: 6),
                const Text(
                  'Add an account by scanning the QR code a website shows when you turn on '
                  'two-step sign-in, or by typing its setup key. Codes work without a connection.',
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 16),
                Center(
                  child: FilledButton.icon(
                    onPressed: _add,
                    icon: const Icon(Icons.add),
                    label: const Text('Add account'),
                  ),
                ),
              ],
            );
          }
          final now = store.now();
          return ListView(
            padding: const EdgeInsets.only(bottom: 24),
            children: [
              for (final a in store.accounts)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                  child: _CodeCard(account: a, now: now, onCopy: _copy, onDelete: () => _delete(a)),
                ),
              const NoticeBox(
                'Accounts are kept only on this phone, in its secure storage. They are not backed '
                'up: keep the recovery codes each website gives you.',
                icon: Icons.lock_outline,
              ),
            ],
          );
        },
      ),
    );
  }
}

class _CodeCard extends StatelessWidget {
  const _CodeCard({
    required this.account,
    required this.now,
    required this.onCopy,
    required this.onDelete,
  });

  final TotpAccount account;
  final DateTime now;
  final void Function(String code) onCopy;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final code = account.codeAt(now);
    final left = account.secondsLeft(now);
    final ending = left <= 5;
    return Card(
      key: Key('account-${account.id}'),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: () => onCopy(code),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 4, 12),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      account.issuer.isEmpty ? account.label : account.issuer,
                      style: theme.textTheme.titleSmall,
                    ),
                    if (account.issuer.isNotEmpty && account.label.isNotEmpty)
                      Text(
                        account.label,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    const SizedBox(height: 4),
                    Text(
                      formatCode(code),
                      key: Key('code-${account.id}'),
                      style: theme.textTheme.headlineMedium?.copyWith(
                        fontFamily: 'Montserrat',
                        fontWeight: FontWeight.w700,
                        letterSpacing: 2,
                        color: ending ? Brand.critical : theme.colorScheme.primary,
                      ),
                    ),
                  ],
                ),
              ),
              SizedBox(
                width: 36,
                height: 36,
                child: Stack(
                  alignment: Alignment.center,
                  children: [
                    CircularProgressIndicator(
                      value: left / account.period,
                      strokeWidth: 3,
                      color: ending ? Brand.critical : Brand.primary,
                      backgroundColor: theme.colorScheme.surfaceContainerHighest,
                    ),
                    Text('$left', style: theme.textTheme.labelSmall),
                  ],
                ),
              ),
              IconButton(
                key: Key('delete-${account.id}'),
                tooltip: 'Remove',
                icon: const Icon(Icons.delete_outline),
                onPressed: onDelete,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Add an account: scan its QR code, paste its otpauth:// link, or type its setup key.
class AddAccountScreen extends StatefulWidget {
  const AddAccountScreen({super.key, required this.store});

  final AuthenticatorStore store;

  @override
  State<AddAccountScreen> createState() => _AddAccountScreenState();
}

class _AddAccountScreenState extends State<AddAccountScreen> {
  final _input = TextEditingController();
  final _label = TextEditingController();
  final _issuer = TextEditingController();
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _input.dispose();
    _label.dispose();
    _issuer.dispose();
    super.dispose();
  }

  TotpAccount _parse(String input) {
    final id = AuthenticatorStore.newId();
    final text = input.trim();
    if (text.toLowerCase().startsWith('otpauth:')) return parseOtpauthUri(text, id: id);
    final secret = validateSecret(text);
    final label = _label.text.trim();
    if (label.isEmpty) throw OtpFormatException('Enter the account name, such as your email.');
    return TotpAccount(id: id, issuer: _issuer.text.trim(), label: label, secret: secret);
  }

  Future<void> _save([String? scanned]) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.store.add(_parse(scanned ?? _input.text));
      if (mounted) Navigator.pop(context, true);
    } on OtpFormatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _scan() async {
    final value = await Navigator.of(context)
        .push<String>(MaterialPageRoute(builder: (_) => const ScanQrScreen()));
    if (value != null && mounted) await _save(value);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isLink = _input.text.trim().toLowerCase().startsWith('otpauth:');
    return Scaffold(
      appBar: AppBar(title: const Text('Add account')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          FilledButton.icon(
            key: const Key('scan-qr'),
            onPressed: _busy ? null : _scan,
            icon: const Icon(Icons.qr_code_scanner),
            label: const Text('Scan QR code'),
          ),
          const SizedBox(height: 24),
          Text('Or enter it yourself', style: theme.textTheme.titleSmall),
          const SizedBox(height: 12),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            ),
          TextField(
            key: const Key('otp-input'),
            controller: _input,
            autocorrect: false,
            enableSuggestions: false,
            minLines: 1,
            maxLines: 3,
            onChanged: (_) => setState(() {}),
            decoration: const InputDecoration(
              labelText: 'Setup key or otpauth:// link',
              helperText: 'The website shows this next to its QR code.',
            ),
          ),
          if (!isLink) ...[
            const SizedBox(height: 12),
            TextField(
              key: const Key('otp-label'),
              controller: _label,
              autocorrect: false,
              decoration: const InputDecoration(labelText: 'Account name (for example your email)'),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const Key('otp-issuer'),
              controller: _issuer,
              decoration: const InputDecoration(labelText: 'Website or service (optional)'),
            ),
          ],
          const SizedBox(height: 20),
          FilledButton.tonal(
            key: const Key('save-account'),
            onPressed: _busy ? null : _save,
            child: const Text('Add account'),
          ),
          const SizedBox(height: 16),
          Text(
            'Typed keys use the usual settings: 6 digits, a new code every 30 seconds, SHA1. '
            'Paste the full otpauth:// link for anything else.',
            style: theme.textTheme.bodySmall,
          ),
        ],
      ),
    );
  }
}

/// Reads one otpauth:// QR code with the camera and returns its text.
class ScanQrScreen extends StatefulWidget {
  const ScanQrScreen({super.key});

  @override
  State<ScanQrScreen> createState() => _ScanQrScreenState();
}

class _ScanQrScreenState extends State<ScanQrScreen> {
  final _controller = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  bool _done = false;
  String? _hint;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_done) return;
    for (final b in capture.barcodes) {
      final value = b.rawValue;
      if (value == null) continue;
      if (value.toLowerCase().startsWith('otpauth:')) {
        _done = true;
        Navigator.pop(context, value);
        return;
      }
      setState(() => _hint = "That QR code isn't an authenticator code.");
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Scan QR code')),
      body: Stack(
        children: [
          MobileScanner(
            controller: _controller,
            onDetect: _onDetect,
            errorBuilder: (context, error) => const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text(
                  "Can't use the camera. Allow camera access for this app in your phone settings, "
                  'or go back and type the setup key.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: Colors.white),
                ),
              ),
            ),
          ),
          Positioned(
            left: 16,
            right: 16,
            bottom: 32,
            child: Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.black54,
                borderRadius: BorderRadius.circular(12),
              ),
              child: Text(
                _hint ?? 'Point the camera at the QR code on the website.',
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
