import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../core/app_lock.dart';
import '../core/session.dart';
import '../core/ui.dart';

/// Permissions that open the Approvals tab.
bool canApproveAnything(Session s) =>
    s.can('access_requests.approve') ||
    s.can('privileged_access.approve') ||
    s.can('changes.approve');

class _Section {
  const _Section(this.items, [this.error]);

  final List<Approval> items;
  final Object? error;
}

class _Inbox {
  const _Inbox(this.access, this.elevation, this.change);

  final _Section? access;
  final _Section? elevation;
  final _Section? change;

  int get count =>
      (access?.items.length ?? 0) + (elevation?.items.length ?? 0) + (change?.items.length ?? 0);

  bool get hasError => access?.error != null || elevation?.error != null || change?.error != null;
}

Future<_Inbox> _loadInbox(Session session) async {
  final api = session.api;
  Future<_Section?> section(bool allowed, Future<List<Approval>> Function() load) async {
    if (!allowed) return null;
    try {
      return _Section(await load());
    } catch (e) {
      return _Section(const [], e);
    }
  }

  final results = await Future.wait([
    section(session.can('access_requests.approve'), () async {
      final r =
          await api.get('/access-requests', query: {'to_approve': true, 'page_size': 100}) as Json;
      return (r['items'] as List)
          .cast<Json>()
          .map(Approval.access)
          .where((a) => a.canDecide)
          .toList();
    }),
    section(session.can('privileged_access.approve'), () async {
      final r = await api.get(
        '/privileged-access/requests',
        query: {'status': 'pending', 'page_size': 100},
      ) as Json;
      return (r['items'] as List)
          .cast<Json>()
          .map(Approval.elevation)
          .where((a) => a.canDecide)
          .toList();
    }),
    section(session.can('changes.approve'), () async {
      final r = await api.get('/security/changes', query: {'status': 'pending'}) as List;
      return r.cast<Json>().map(Approval.change).where((a) => a.canDecide).toList();
    }),
  ]);
  return _Inbox(results[0], results[1], results[2]);
}

/// Loads one approval for a notification link.
Future<Approval> fetchApproval(Session session, ApprovalKind kind, String id) async {
  final api = session.api;
  switch (kind) {
    case ApprovalKind.access:
      return Approval.access(await api.get('/access-requests/$id') as Json);
    case ApprovalKind.elevation:
      return Approval.elevation(await api.get('/privileged-access/requests/$id') as Json);
    case ApprovalKind.change:
      final all = (await api.get('/security/changes') as List).cast<Json>();
      final match = all.where((c) => c['id'] == id);
      if (match.isEmpty) throw ApiException(404, 'not_found', 'This change was not found.');
      return Approval.change(match.first);
  }
}

/// Sends an approve or reject decision. The caller has already confirmed it is the owner.
Future<void> sendDecision(
  ApiClient api,
  Approval a, {
  required bool approve,
  required String comment,
  String? password,
}) async {
  final note = comment.trim().isEmpty ? null : comment.trim();
  switch (a.kind) {
    case ApprovalKind.access:
      await api.post(
        '/access-requests/${a.id}/${approve ? 'approve' : 'reject'}',
        body: {'approve': approve, 'comment': note},
      );
    case ApprovalKind.elevation:
      await api.post(
        '/privileged-access/requests/${a.id}/${approve ? 'approve' : 'reject'}',
        body: {'comment': note},
      );
    case ApprovalKind.change:
      await api.post(
        '/security/changes/${a.id}/decide',
        body: {'approve': approve, 'comment': note, if (approve) 'password': password},
      );
  }
}

class ApprovalsScreen extends StatefulWidget {
  const ApprovalsScreen({super.key, required this.session, required this.lock});

  final Session session;
  final AppLock lock;

  @override
  State<ApprovalsScreen> createState() => _ApprovalsScreenState();
}

class _ApprovalsScreenState extends State<ApprovalsScreen> {
  final _loader = GlobalKey<LoaderState<_Inbox>>();

  Future<void> _open(Approval a) async {
    final result = await Navigator.of(context).push<String>(
      MaterialPageRoute(
        builder: (_) =>
            ApprovalDetailScreen(session: widget.session, lock: widget.lock, approval: a),
      ),
    );
    if (result != null && mounted) {
      showMessage(context, result);
      await _loader.currentState?.reload();
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Approvals')),
      body: Loader<_Inbox>(
        key: _loader,
        load: () => _loadInbox(widget.session),
        builder: (context, inbox, reload) {
          if (inbox.count == 0 && !inbox.hasError) {
            return const EmptyView(
              icon: Icons.task_alt,
              title: 'Nothing waiting for you',
              message:
                  'Access requests, privileged elevations and critical changes you can '
                  'approve appear here.',
            );
          }
          return ListView(
            padding: const EdgeInsets.only(bottom: 24),
            children: [
              ..._section('Access requests', inbox.access),
              ..._section('Privileged elevation', inbox.elevation),
              ..._section('Critical changes', inbox.change),
            ],
          );
        },
      ),
    );
  }

  List<Widget> _section(String title, _Section? s) {
    if (s == null || (s.items.isEmpty && s.error == null)) return const [];
    return [
      SectionHeader('$title (${s.items.length})'),
      if (s.error != null)
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Text(
            "Couldn't load these: ${errorText(s.error!)}",
            style: TextStyle(color: Theme.of(context).colorScheme.error),
          ),
        ),
      for (final a in s.items)
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: _ApprovalCard(approval: a, onTap: () => _open(a)),
        ),
    ];
  }
}

class _ApprovalCard extends StatelessWidget {
  const _ApprovalCard({required this.approval, required this.onTap});

  final Approval approval;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final a = approval;
    final theme = Theme.of(context);
    final prefix = switch (a.kind) {
      ApprovalKind.access => 'access',
      ApprovalKind.elevation => 'elevation',
      ApprovalKind.change => 'change',
    };
    final who = [
      if (a.forWhom != null) 'For ${a.forWhom!.name}',
      if (a.requestedBy != null) 'asked by ${a.requestedBy!.name}',
    ].join(' · ');
    return Card(
      child: ListTile(
        key: Key('$prefix-${a.id}'),
        onTap: onTap,
        title: Text(a.what, maxLines: 2, overflow: TextOverflow.ellipsis),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (who.isNotEmpty) Text(capitalise(who)),
            const SizedBox(height: 4),
            Wrap(
              spacing: 6,
              runSpacing: 4,
              children: [
                Pill(
                  a.kind == ApprovalKind.change
                      ? (changeKindLabels[a.changeKind] ?? a.whatType)
                      : a.howLong,
                ),
                if (a.privileged && a.kind == ApprovalKind.access)
                  const Pill('Privileged', color: Brand.warning),
                if (a.conflicts.isNotEmpty) const Pill('SoD conflict', color: Brand.critical),
                Pill(timeAgo(a.createdAt)),
              ],
            ),
          ],
        ),
        trailing: Icon(Icons.chevron_right, color: theme.colorScheme.outline),
      ),
    );
  }
}

/// One request: who asked, what, why and for how long, with Approve and Reject.
class ApprovalDetailScreen extends StatefulWidget {
  const ApprovalDetailScreen({
    super.key,
    required this.session,
    required this.lock,
    this.approval,
    this.load,
  }) : assert(approval != null || load != null);

  final Session session;
  final AppLock lock;
  final Approval? approval;

  /// Used when opened from a notification, with only the id.
  final Future<Approval> Function()? load;

  @override
  State<ApprovalDetailScreen> createState() => _ApprovalDetailScreenState();
}

class _ApprovalDetailScreenState extends State<ApprovalDetailScreen> {
  bool _busy = false;

  Future<Approval> _load() async => widget.approval ?? await widget.load!();

  Future<void> _decide(Approval a, bool approve) async {
    final input = await showDialog<({String comment, String? password})>(
      context: context,
      builder: (_) => _DecisionDialog(approval: a, approve: approve),
    );
    if (input == null || !mounted) return;
    final verb = approve ? 'approve' : 'reject';
    final ok = await widget.lock.confirm("Confirm it's you to $verb this request");
    if (!mounted) return;
    if (!ok) {
      showMessage(context, "Nothing was sent: we couldn't confirm it's you.", error: true);
      return;
    }
    setState(() => _busy = true);
    try {
      await sendDecision(
        widget.session.api,
        a,
        approve: approve,
        comment: input.comment,
        password: input.password,
      );
      if (mounted) Navigator.pop(context, approve ? 'Approved.' : 'Rejected.');
    } catch (e) {
      if (mounted) showMessage(context, errorText(e), error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Request')),
      body: Loader<Approval>(load: _load, builder: (context, a, reload) => _body(context, a)),
    );
  }

  Widget _body(BuildContext context, Approval a) {
    final theme = Theme.of(context);
    final changes = a.payload['changes'];
    final weakening = a.payload['weakening'];
    return ListView(
      padding: const EdgeInsets.only(bottom: 32),
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
          child: Wrap(
            spacing: 6,
            children: [
              Pill(
                a.kind == ApprovalKind.change
                    ? (changeKindLabels[a.changeKind] ?? a.whatType)
                    : a.whatType,
              ),
              if (a.privileged && a.kind != ApprovalKind.change)
                const Pill('Privileged', color: Brand.warning),
              if (!a.pending) Pill(capitalise(a.status)),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
          child: Text(a.what, style: theme.textTheme.titleLarge),
        ),
        if (a.conflicts.isNotEmpty)
          NoticeBox(
            'Breaks separation-of-duties rule: ${a.conflicts.join(', ')}. Approve only if '
            'there is a good reason and another control covers the risk.',
            icon: Icons.warning_amber_rounded,
            color: Brand.critical,
          ),
        if (weakening is List && weakening.isNotEmpty)
          NoticeBox(
            'This weakens security: ${weakening.map((w) => humanise('$w')).join(', ')}.',
            icon: Icons.warning_amber_rounded,
            color: Brand.warning,
          ),
        const SizedBox(height: 8),
        InfoRow('Who asked', _person(a.requestedBy)),
        if (a.forWhom != null) InfoRow('For', _person(a.forWhom)),
        InfoRow('What', a.what),
        if (a.why.isNotEmpty) InfoRow('Why', a.why),
        InfoRow('How long', a.howLong),
        if (a.ticket != null && a.ticket!.isNotEmpty) InfoRow('Ticket', a.ticket!),
        if (a.kind == ApprovalKind.elevation)
          InfoRow('Approvals', '${a.approvalsDone} of ${a.approvalsRequired}'),
        InfoRow('Requested', formatDateTime(a.createdAt)),
        if (a.expiresAt != null) InfoRow('Expires', formatDateTime(a.expiresAt!)),
        if (changes is Map && changes.isNotEmpty) ...[
          const SectionHeader('What changes'),
          for (final e in changes.entries) InfoRow(humanise('${e.key}'), '${e.value}'),
        ],
        if (a.steps.isNotEmpty) ...[
          const SectionHeader('Approval steps'),
          for (final s in a.steps)
            InfoRow(
              'Step ${s.step}',
              '${humanise(s.approverType)} · ${switch (s.decision) {
                'approved' => 'Approved${s.decidedBy == null ? '' : ' by ${s.decidedBy!.name}'}',
                'rejected' => 'Rejected${s.decidedBy == null ? '' : ' by ${s.decidedBy!.name}'}',
                _ => s.step == a.currentStep ? 'Waiting (you)' : 'Waiting',
              }}',
            ),
        ],
        const SizedBox(height: 24),
        if (a.canDecide && a.pending)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    key: const Key('reject'),
                    onPressed: _busy ? null : () => _decide(a, false),
                    child: const Text('Reject'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: FilledButton(
                    key: const Key('approve'),
                    onPressed: _busy ? null : () => _decide(a, true),
                    child: const Text('Approve'),
                  ),
                ),
              ],
            ),
          )
        else
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Text(
              a.pending
                  ? "You can't decide this request: you asked for it, it is for you, or "
                        "you're not an approver at this step."
                  : 'This request has already been decided.',
              style: theme.textTheme.bodySmall,
            ),
          ),
        const SizedBox(height: 12),
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 16),
          child: Text(
            'Your phone asks for Face ID, fingerprint or passcode before your decision is sent.',
            textAlign: TextAlign.center,
          ),
        ),
      ],
    );
  }

  String _person(Person? p) {
    if (p == null) return 'Unknown';
    return p.email == null || p.email == p.name ? p.name : '${p.name} (${p.email})';
  }
}

class _DecisionDialog extends StatefulWidget {
  const _DecisionDialog({required this.approval, required this.approve});

  final Approval approval;
  final bool approve;

  @override
  State<_DecisionDialog> createState() => _DecisionDialogState();
}

class _DecisionDialogState extends State<_DecisionDialog> {
  final _comment = TextEditingController();
  final _password = TextEditingController();
  String? _error;

  bool get _needsPassword => widget.approve && widget.approval.kind == ApprovalKind.change;

  @override
  void dispose() {
    _comment.dispose();
    _password.dispose();
    super.dispose();
  }

  void _submit() {
    final comment = _comment.text.trim();
    if (!widget.approve && comment.length < 3) {
      setState(() => _error = 'Give a reason (at least 3 characters).');
      return;
    }
    if (_needsPassword && _password.text.isEmpty) {
      setState(() => _error = 'Enter your password to approve this change.');
      return;
    }
    Navigator.pop(context, (comment: comment, password: _needsPassword ? _password.text : null));
  }

  @override
  Widget build(BuildContext context) {
    final approve = widget.approve;
    return AlertDialog(
      title: Text(approve ? 'Approve this request?' : 'Reject this request?'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(widget.approval.what, style: Theme.of(context).textTheme.titleSmall),
            const SizedBox(height: 12),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ),
            TextField(
              key: const Key('decision-comment'),
              controller: _comment,
              maxLength: 500,
              minLines: 1,
              maxLines: 4,
              decoration: InputDecoration(
                labelText: approve ? 'Comment (optional)' : 'Reason (required)',
              ),
            ),
            if (_needsPassword) ...[
              const SizedBox(height: 8),
              TextField(
                key: const Key('decision-password'),
                controller: _password,
                obscureText: true,
                autofillHints: const [AutofillHints.password],
                decoration: const InputDecoration(
                  labelText: 'Your console password',
                  helperText: 'Critical changes need your password again.',
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(
          key: const Key('confirm-decision'),
          style: approve ? null : FilledButton.styleFrom(backgroundColor: Brand.critical),
          onPressed: _submit,
          child: Text(approve ? 'Approve' : 'Reject'),
        ),
      ],
    );
  }
}
