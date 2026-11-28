import 'package:flutter/material.dart';

import '../api/models.dart';
import '../core/app_lock.dart';
import '../core/session.dart';
import '../core/ui.dart';

/// Find a person in the directory, to take an emergency action.
class PeopleSearchScreen extends StatefulWidget {
  const PeopleSearchScreen({super.key, required this.session, required this.lock});

  final Session session;
  final AppLock lock;

  @override
  State<PeopleSearchScreen> createState() => _PeopleSearchScreenState();
}

class _PeopleSearchScreenState extends State<PeopleSearchScreen> {
  final _query = TextEditingController();
  List<Identity>? _results;
  Object? _error;
  bool _busy = false;

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Future<void> _search() async {
    final q = _query.text.trim();
    if (q.length < 2) {
      setState(() => _error = 'Type at least 2 characters.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final r =
          await widget.session.api.get('/identities', query: {'q': q, 'page_size': 25}) as Json;
      if (!mounted) return;
      setState(() => _results = (r['items'] as List).cast<Json>().map(Identity.new).toList());
    } catch (e) {
      if (mounted) setState(() => _error = e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final results = _results;
    return Scaffold(
      appBar: AppBar(title: const Text('Find a person')),
      body: ListView(
        children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: TextField(
              key: const Key('people-search'),
              controller: _query,
              autofocus: true,
              textInputAction: TextInputAction.search,
              onSubmitted: (_) => _search(),
              decoration: InputDecoration(
                labelText: 'Name, email, username or employee ID',
                suffixIcon: IconButton(
                  tooltip: 'Search',
                  icon: const Icon(Icons.search),
                  onPressed: _busy ? null : _search,
                ),
              ),
            ),
          ),
          if (_busy) const LinearProgressIndicator(),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Text(
                _error is String ? _error as String : errorText(_error!),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          if (results != null && results.isEmpty)
            const Padding(padding: EdgeInsets.all(24), child: Text('Nobody matches that search.')),
          if (results != null)
            for (final i in results)
              ListTile(
                key: Key('identity-${i.id}'),
                leading: CircleAvatar(child: Text(initials(i.displayName))),
                title: Text(i.displayName),
                subtitle: Text([i.email, identityStatusLabels[i.status] ?? i.status].join(' · ')),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => Navigator.of(context).push(
                  MaterialPageRoute(
                    builder: (_) => IdentityScreen(
                      session: widget.session,
                      lock: widget.lock,
                      identityId: i.id,
                    ),
                  ),
                ),
              ),
        ],
      ),
    );
  }
}

/// A person, with the two emergency actions available on mobile: suspend now and end all
/// sessions. Everything else about identities is managed on the web console.
class IdentityScreen extends StatefulWidget {
  const IdentityScreen({
    super.key,
    required this.session,
    required this.lock,
    required this.identityId,
  });

  final Session session;
  final AppLock lock;
  final String identityId;

  @override
  State<IdentityScreen> createState() => _IdentityScreenState();
}

class _IdentityScreenState extends State<IdentityScreen> {
  final _loader = GlobalKey<LoaderState<Identity>>();
  bool _busy = false;

  Future<bool> _confirmOwner(String reason) async {
    final ok = await widget.lock.confirm(reason);
    if (!ok && mounted) {
      showMessage(context, "Nothing was done: we couldn't confirm it's you.", error: true);
    }
    return ok;
  }

  Future<void> _suspend(Identity i) async {
    final reason = await showDialog<String>(
      context: context,
      builder: (_) => _SuspendDialog(name: i.displayName),
    );
    if (reason == null || !mounted) return;
    if (!await _confirmOwner('Confirm it\'s you to suspend ${i.displayName}')) return;
    setState(() => _busy = true);
    try {
      await widget.session.api.post('/identities/${i.id}/suspend', body: {'reason': reason});
      if (mounted) showMessage(context, '${i.displayName} is suspended.');
      await _loader.currentState?.reload();
    } catch (e) {
      if (mounted) showMessage(context, errorText(e), error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _endSessions(Identity i) async {
    final ok = await confirmDialog(
      context,
      title: 'End all sessions?',
      message:
          '${i.displayName} is signed out everywhere, on every app and device, and has to sign '
          'in again. Their account stays active.',
      confirmLabel: 'End all sessions',
      confirmKey: const Key('confirm-revoke'),
      destructive: true,
    );
    if (!ok || !mounted) return;
    if (!await _confirmOwner('Confirm it\'s you to end ${i.displayName}\'s sessions')) return;
    setState(() => _busy = true);
    try {
      await widget.session.api.post('/identities/${i.id}/sessions/revoke-all', body: {});
      if (mounted) showMessage(context, 'All sessions ended.');
    } catch (e) {
      if (mounted) showMessage(context, errorText(e), error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final session = widget.session;
    return Scaffold(
      appBar: AppBar(title: const Text('Person')),
      body: Loader<Identity>(
        key: _loader,
        load: () async =>
            Identity(await session.api.get('/identities/${widget.identityId}') as Json),
        builder: (context, i, reload) {
          final theme = Theme.of(context);
          final canSuspend = session.can('users.suspend') && i.canBeSuspended;
          final canRevoke = session.can('sessions.revoke');
          return ListView(
            padding: const EdgeInsets.only(bottom: 32),
            children: [
              ListTile(
                contentPadding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
                leading: CircleAvatar(radius: 24, child: Text(initials(i.displayName))),
                title: Text(i.displayName, style: theme.textTheme.titleLarge),
                subtitle: Text(i.email),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  children: [
                    Pill(identityStatusLabels[i.status] ?? i.status, color: Brand.status(i.status)),
                    Pill(capitalise(i.identityType)),
                    if (i.privileged) const Pill('Privileged', color: Brand.warning),
                    Pill(
                      i.mfaEnrolled ? 'MFA on' : 'No MFA',
                      color: i.mfaEnrolled ? Brand.success : Brand.critical,
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 8),
              if (i.username != null) InfoRow('Username', i.username!),
              if (i.jobTitle != null) InfoRow('Job title', i.jobTitle!),
              if (i.department != null) InfoRow('Department', i.department!),
              if (i.manager != null) InfoRow('Manager', i.manager!.name),
              InfoRow(
                'Last sign-in',
                i.lastLoginAt == null ? 'Never' : formatDateTime(i.lastLoginAt!),
              ),
              if (i.status == 'suspended' && i.suspendedReason != null)
                InfoRow('Suspended', i.suspendedReason!),
              if (canSuspend || canRevoke) ...[
                const SectionHeader('Emergency actions'),
                const NoticeBox(
                  'Use these if you believe the account is being misused right now. Restoring '
                  'access and other changes are done on the web console.',
                  icon: Icons.emergency_outlined,
                  color: Brand.critical,
                ),
                const SizedBox(height: 8),
                if (canSuspend)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                    child: FilledButton.icon(
                      key: const Key('suspend'),
                      style: FilledButton.styleFrom(backgroundColor: Brand.critical),
                      onPressed: _busy ? null : () => _suspend(i),
                      icon: const Icon(Icons.block),
                      label: const Text('Suspend now'),
                    ),
                  ),
                if (canRevoke)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                    child: OutlinedButton.icon(
                      key: const Key('revoke-sessions'),
                      onPressed: _busy ? null : () => _endSessions(i),
                      icon: const Icon(Icons.logout),
                      label: const Text('End all sessions'),
                    ),
                  ),
              ],
            ],
          );
        },
      ),
    );
  }
}

class _SuspendDialog extends StatefulWidget {
  const _SuspendDialog({required this.name});

  final String name;

  @override
  State<_SuspendDialog> createState() => _SuspendDialogState();
}

class _SuspendDialogState extends State<_SuspendDialog> {
  final _reason = TextEditingController();
  String? _error;

  @override
  void dispose() {
    _reason.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text('Suspend ${widget.name}?'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Text(
            'They are signed out and blocked from every connected application until an '
            'administrator restores them. Privileged access they hold ends now.',
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('suspend-reason'),
            controller: _reason,
            maxLength: 300,
            decoration: InputDecoration(labelText: 'Reason (required)', errorText: _error),
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(
          key: const Key('confirm-suspend'),
          style: FilledButton.styleFrom(backgroundColor: Brand.critical),
          onPressed: () {
            final r = _reason.text.trim();
            if (r.length < 3) {
              setState(() => _error = 'Give a reason (at least 3 characters).');
              return;
            }
            Navigator.pop(context, r);
          },
          child: const Text('Suspend now'),
        ),
      ],
    );
  }
}
