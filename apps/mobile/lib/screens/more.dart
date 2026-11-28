import 'package:flutter/material.dart';

import '../api/models.dart';
import '../core/app_lock.dart';
import '../core/config.dart';
import '../core/push.dart';
import '../core/session.dart';
import '../core/ui.dart';
import 'shell.dart';

class MoreScreen extends StatelessWidget {
  const MoreScreen({super.key, required this.session, required this.push, required this.lock});

  final Session session;
  final PushService push;
  final AppLock lock;

  @override
  Widget build(BuildContext context) {
    final me = session.me;
    final membership = session.membership;
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('More')),
      body: ListView(
        children: [
          _Header('My console account'),
          ListTile(
            key: const Key('my-account'),
            leading: CircleAvatar(child: Text(initials(me?.fullName ?? '?'))),
            title: Text(me?.fullName ?? ''),
            subtitle: Text(me?.email ?? ''),
          ),
          ListTile(
            key: const Key('organisation'),
            leading: const Icon(Icons.domain_outlined),
            title: Text(membership?.organisationName ?? 'No organisation chosen'),
            subtitle: Text(membership?.roleLabel ?? ''),
            trailing: (me?.memberships.length ?? 0) > 1 ? const Text('Switch') : null,
            onTap: (me?.memberships.length ?? 0) > 1 ? () => _switchOrg(context) : null,
          ),
          ListTile(
            leading: const Icon(Icons.inbox_outlined),
            title: const Text('Notifications'),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute(
                builder: (_) => NotificationsScreen(session: session, lock: lock),
              ),
            ),
          ),
          const Divider(),
          _Header('Notifications on this phone'),
          ListenableBuilder(
            listenable: push,
            builder: (context, _) => ListTile(
              leading: Icon(
                push.state == PushState.enabled
                    ? Icons.notifications_active_outlined
                    : Icons.notifications_off_outlined,
              ),
              title: Text(switch (push.state) {
                PushState.enabled => 'Push notifications are on',
                PushState.denied => 'Notifications are blocked',
                PushState.notConfigured => 'Push is not set up in this build',
                PushState.error => "Couldn't turn on notifications",
              }),
              subtitle: Text(switch (push.state) {
                PushState.enabled =>
                  'Approval requests and security alerts arrive even when the app is closed.',
                PushState.denied => 'Allow notifications for this app in your phone settings.',
                PushState.notConfigured => 'Notifications will be available in the store version.',
                PushState.error => push.lastError ?? 'Try again later.',
              }),
              trailing: push.state == PushState.enabled
                  ? TextButton(onPressed: () => _testPush(context), child: const Text('Test'))
                  : null,
            ),
          ),
          const Divider(),
          _Header('Security'),
          ListenableBuilder(
            listenable: lock,
            builder: (context, _) => SwitchListTile(
              secondary: const Icon(Icons.fingerprint),
              title: const Text('App lock'),
              subtitle: Text(
                lock.supported
                    ? 'Ask for Face ID, fingerprint or passcode when opening the app.'
                    : 'Set a screen lock on this phone to use the app lock.',
              ),
              value: lock.enabled,
              onChanged: lock.supported
                  ? (v) async {
                      final ok = await lock.setEnabled(v);
                      if (!ok && context.mounted) {
                        showMessage(context, "Couldn't confirm it's you.", error: true);
                      }
                    }
                  : null,
            ),
          ),
          ListTile(
            leading: Icon(
              me?.mfaEnabled == true ? Icons.verified_user_outlined : Icons.gpp_maybe_outlined,
            ),
            title: Text(
              me?.mfaEnabled == true ? 'Two-step sign-in is on' : 'Two-step sign-in is off',
            ),
            subtitle: const Text(
              'Manage it on the web console under your account security settings.',
            ),
          ),
          const Divider(),
          ListTile(
            leading: Icon(Icons.logout, color: theme.colorScheme.error),
            title: Text('Sign out', style: TextStyle(color: theme.colorScheme.error)),
            subtitle: const Text(
              'This phone stops receiving notifications. Authenticator accounts stay on it.',
            ),
            onTap: () async {
              final ok = await showDialog<bool>(
                context: context,
                builder: (context) => AlertDialog(
                  title: const Text('Sign out?'),
                  content: const Text(
                    'You will stop receiving notifications on this phone. Your authenticator '
                    'accounts are kept.',
                  ),
                  actions: [
                    TextButton(
                      onPressed: () => Navigator.pop(context, false),
                      child: const Text('Cancel'),
                    ),
                    FilledButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: const Text('Sign out'),
                    ),
                  ],
                ),
              );
              if (ok == true) await session.signOut();
            },
          ),
          const Divider(),
          _Header('About'),
          ListTile(
            leading: const Icon(Icons.shield_outlined),
            title: Text(AppConfig.productName),
            subtitle: Text(
              'Version ${AppConfig.appVersion}. Approve access, respond to security alerts and '
              'keep your own sign-in codes in one app.',
            ),
          ),
          const SizedBox(height: 8),
          const SizedBox(height: 4),
          const PoweredBy(),
          const SizedBox(height: 32),
        ],
      ),
    );
  }

  Future<void> _testPush(BuildContext context) async {
    try {
      final r = await session.api.post('/me/push-devices/test', org: false) as Json;
      if (context.mounted) showMessage(context, r['message'] as String);
    } catch (e) {
      if (context.mounted) showMessage(context, errorText(e), error: true);
    }
  }

  void _switchOrg(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final m in session.me!.memberships)
              ListTile(
                title: Text(m.organisationName),
                subtitle: Text(m.roleLabel),
                trailing: m.organisationId == session.orgId ? const Icon(Icons.check) : null,
                onTap: () {
                  session.selectOrganisation(m.organisationId);
                  Navigator.pop(context);
                },
              ),
          ],
        ),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header(this.text);

  final String text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
    child: Text(text, style: Theme.of(context).textTheme.labelLarge),
  );
}

class NotificationsScreen extends StatefulWidget {
  const NotificationsScreen({super.key, required this.session, required this.lock});

  final Session session;
  final AppLock lock;

  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  final _loader = GlobalKey<LoaderState<List<AppNotification>>>();

  Future<void> _markAllRead() async {
    try {
      await widget.session.api.post('/notifications/read', body: {});
      await _loader.currentState?.reload();
    } catch (e) {
      if (mounted) showMessage(context, errorText(e), error: true);
    }
  }

  void _open(AppNotification n) {
    final session = widget.session;
    session.api.post('/notifications/read', body: {}).ignore();
    final org = n.organisationId;
    final belongs = session.me?.memberships.any((m) => m.organisationId == org) ?? false;
    if (org != null && org != session.orgId && belongs) {
      // Links belong to one organisation: switch to it, then the home screen opens the link.
      Navigator.of(context).popUntil((route) => route.isFirst);
      session.selectOrganisation(org);
      session.openLink(n.link!);
      return;
    }
    openLink(context, session, widget.lock, n.link!);
  }

  @override
  Widget build(BuildContext context) {
    final session = widget.session;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Notifications'),
        actions: [TextButton(onPressed: _markAllRead, child: const Text('Mark all read'))],
      ),
      body: Loader<List<AppNotification>>(
        key: _loader,
        load: () async {
          final r = await session.api.get('/notifications', query: {'limit': 50}) as Json;
          return (r['items'] as List).cast<Json>().map(AppNotification.new).toList();
        },
        builder: (context, items, reload) {
          if (items.isEmpty) {
            return const EmptyView(icon: Icons.inbox_outlined, title: "You're all caught up");
          }
          return ListView.separated(
            itemCount: items.length,
            separatorBuilder: (_, _) => const Divider(height: 1),
            itemBuilder: (context, i) {
              final n = items[i];
              return ListTile(
                leading: Icon(
                  n.severity == 'info' ? Icons.info_outline : Icons.warning_amber_rounded,
                  color: Brand.severity(n.severity),
                ),
                title: Text(
                  n.title,
                  style: TextStyle(fontWeight: n.read ? FontWeight.normal : FontWeight.w600),
                ),
                subtitle: Text(
                  '${n.body}\n${timeAgo(n.createdAt)}',
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                ),
                isThreeLine: true,
                onTap: n.link == null ? null : () => _open(n),
              );
            },
          );
        },
      ),
    );
  }
}
