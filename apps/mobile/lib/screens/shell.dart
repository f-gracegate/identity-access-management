import 'dart:async';

import 'package:flutter/material.dart';

import '../api/models.dart';
import '../core/app_lock.dart';
import '../core/authenticator_store.dart';
import '../core/push.dart';
import '../core/session.dart';
import 'alerts.dart';
import 'approvals.dart';
import 'authenticator.dart';
import 'more.dart';

/// Opens an in-app link from a notification: `/findings/ID`, `/requests/ID`, `/privileged/ID`
/// or `/changes/ID` (older links with `/security/` or `/governance/` prefixes also work).
void openLink(BuildContext context, Session session, AppLock lock, String link) {
  final parts = Uri.parse(link).pathSegments;
  if (parts.length < 2) return;
  final id = parts.last;
  final path = parts.sublist(0, parts.length - 1).join('/');
  Widget approval(ApprovalKind kind) => ApprovalDetailScreen(
    session: session,
    lock: lock,
    load: () => fetchApproval(session, kind, id),
  );
  final Widget? screen = switch (path) {
    'security/findings' ||
    'findings' => FindingDetailScreen(session: session, lock: lock, findingId: id),
    'governance/requests' || 'requests' || 'access-requests' => approval(ApprovalKind.access),
    'privileged' || 'privileged-access/requests' => approval(ApprovalKind.elevation),
    'security/changes' || 'changes' => approval(ApprovalKind.change),
    _ => null,
  };
  if (screen == null) return;
  final messenger = ScaffoldMessenger.of(context);
  Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => screen)).then((result) {
    if (result != null) messenger.showSnackBar(SnackBar(content: Text(result)));
  });
}

class _Tab {
  const _Tab(this.icon, this.label, this.build);

  final IconData icon;
  final String label;
  final Widget Function() build;
}

class HomeShell extends StatefulWidget {
  const HomeShell({
    super.key,
    required this.session,
    required this.push,
    required this.lock,
    required this.authenticator,
  });

  final Session session;
  final PushService push;
  final AppLock lock;
  final AuthenticatorStore authenticator;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  int _tab = 0;
  StreamSubscription<dynamic>? _foreground;

  @override
  void initState() {
    super.initState();
    widget.session.addListener(_onSession);
    widget.push.enable();
    _foreground = widget.push.foreground.stream.listen((m) {
      if (!mounted) return;
      final title = m.notification?.title ?? 'New notification';
      final link = m.data['link'] as String?;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(title),
          action: link == null
              ? null
              : SnackBarAction(
                  label: 'Open',
                  onPressed: () => openLink(context, widget.session, widget.lock, link),
                ),
        ),
      );
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _onSession());
  }

  @override
  void dispose() {
    widget.session.removeListener(_onSession);
    _foreground?.cancel();
    super.dispose();
  }

  void _onSession() {
    final link = widget.session.takePendingLink();
    if (link != null && mounted) openLink(context, widget.session, widget.lock, link);
  }

  @override
  Widget build(BuildContext context) {
    final session = widget.session;
    final lock = widget.lock;
    final tabs = [
      if (canApproveAnything(session))
        _Tab(
          Icons.fact_check_outlined,
          'Approvals',
          () => ApprovalsScreen(session: session, lock: lock),
        ),
      if (session.can('findings.read'))
        _Tab(
          Icons.notifications_active_outlined,
          'Alerts',
          () => AlertsScreen(session: session, lock: lock),
        ),
      _Tab(
        Icons.pin_outlined,
        'Authenticator',
        () => AuthenticatorScreen(store: widget.authenticator),
      ),
      _Tab(
        Icons.more_horiz,
        'More',
        () => MoreScreen(session: session, push: widget.push, lock: lock),
      ),
    ];
    final index = _tab.clamp(0, tabs.length - 1);
    return Scaffold(
      body: IndexedStack(index: index, children: [for (final t in tabs) t.build()]),
      bottomNavigationBar: NavigationBar(
        selectedIndex: index,
        onDestinationSelected: (i) => setState(() => _tab = i),
        destinations: [
          for (final t in tabs) NavigationDestination(icon: Icon(t.icon), label: t.label),
        ],
      ),
    );
  }
}
