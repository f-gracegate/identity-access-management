import 'package:flutter/material.dart';

import '../api/models.dart';
import '../core/app_lock.dart';
import '../core/session.dart';
import '../core/ui.dart';
import 'people.dart';

const findingDisclaimer =
    'A finding is a risk indicator, not proof that an account is compromised. Check the details '
    'before acting.';

/// Open critical and high security findings.
class AlertsScreen extends StatelessWidget {
  const AlertsScreen({super.key, required this.session, required this.lock});

  final Session session;
  final AppLock lock;

  @override
  Widget build(BuildContext context) {
    final canSearch = session.can('users.read');
    return Scaffold(
      appBar: AppBar(
        title: const Text('Alerts'),
        actions: [
          if (canSearch)
            IconButton(
              key: const Key('people-search-open'),
              tooltip: 'Find a person',
              icon: const Icon(Icons.person_search_outlined),
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute(
                  builder: (_) => PeopleSearchScreen(session: session, lock: lock),
                ),
              ),
            ),
        ],
      ),
      body: Loader<List<Finding>>(
        load: () async {
          final r = await session.api.get(
            '/findings',
            query: {'severity': 'critical,high', 'status': 'open,acknowledged', 'page_size': 100},
          ) as Json;
          return (r['items'] as List).cast<Json>().map(Finding.new).toList();
        },
        builder: (context, items, reload) {
          if (items.isEmpty) {
            return const EmptyView(
              icon: Icons.verified_user_outlined,
              title: 'No critical or high findings',
              message: 'New findings from the security checks appear here.',
            );
          }
          return ListView(
            padding: const EdgeInsets.only(bottom: 24),
            children: [
              const NoticeBox(findingDisclaimer),
              const SizedBox(height: 8),
              for (final f in items)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                  child: Card(
                    child: ListTile(
                      key: Key('finding-${f.id}'),
                      title: Text(f.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                      subtitle: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text([f.kindLabel, if (f.identity != null) f.identity!.name].join(' · ')),
                          const SizedBox(height: 4),
                          Wrap(
                            spacing: 6,
                            runSpacing: 4,
                            children: [
                              SeverityBadge(f.severity),
                              if (f.status != 'open')
                                Pill(findingStatusLabels[f.status] ?? f.status),
                              Pill(timeAgo(f.lastSeenAt)),
                            ],
                          ),
                        ],
                      ),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: () async {
                        await Navigator.of(context).push(
                          MaterialPageRoute(
                            builder: (_) =>
                                FindingDetailScreen(session: session, lock: lock, findingId: f.id),
                          ),
                        );
                        await reload();
                      },
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}

class FindingDetailScreen extends StatefulWidget {
  const FindingDetailScreen({
    super.key,
    required this.session,
    required this.lock,
    required this.findingId,
  });

  final Session session;
  final AppLock lock;
  final String findingId;

  @override
  State<FindingDetailScreen> createState() => _FindingDetailScreenState();
}

class _FindingDetailScreenState extends State<FindingDetailScreen> {
  final _loader = GlobalKey<LoaderState<Finding>>();
  bool _busy = false;

  Future<void> _acknowledge() async {
    setState(() => _busy = true);
    try {
      await widget.session.api.patch('/findings/${widget.findingId}', {'status': 'acknowledged'});
      if (mounted) showMessage(context, 'Acknowledged. The team can see you are looking at it.');
      await _loader.currentState?.reload();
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
      appBar: AppBar(title: const Text('Finding')),
      body: Loader<Finding>(
        key: _loader,
        load: () async => Finding(await session.api.get('/findings/${widget.findingId}') as Json),
        builder: (context, f, reload) {
          final theme = Theme.of(context);
          return ListView(
            padding: const EdgeInsets.only(bottom: 32),
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
                child: Wrap(
                  spacing: 6,
                  children: [
                    SeverityBadge(f.severity),
                    Pill(findingStatusLabels[f.status] ?? f.status),
                    Pill(f.kindLabel),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
                child: Text(f.title, style: theme.textTheme.titleLarge),
              ),
              const NoticeBox(findingDisclaimer),
              if (f.description.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                  child: Text(f.description),
                ),
              if (f.recommendation != null && f.recommendation!.isNotEmpty) ...[
                const SectionHeader('What to do'),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Text(f.recommendation!),
                ),
              ],
              const SectionHeader('Details'),
              if (f.application != null) InfoRow('Application', f.application!),
              InfoRow('Seen', f.occurrences == 1 ? 'Once' : '${f.occurrences} times'),
              if (f.firstSeenAt != null) InfoRow('First seen', formatDateTime(f.firstSeenAt!)),
              InfoRow('Last seen', formatDateTime(f.lastSeenAt)),
              for (final e in f.evidence.entries)
                if (e.value is! Map && e.value is! List) InfoRow(humanise(e.key), '${e.value}'),
              if (f.identity != null) ...[
                const SectionHeader('Person'),
                ListTile(
                  key: const Key('finding-identity'),
                  leading: CircleAvatar(child: Text(initials(f.identity!.name))),
                  title: Text(f.identity!.name),
                  subtitle: Text(
                    [
                      if (f.identity!.email != null) f.identity!.email!,
                      if (f.identity!.status != null)
                        identityStatusLabels[f.identity!.status] ?? f.identity!.status!,
                    ].join(' · '),
                  ),
                  trailing: session.can('users.read') ? const Icon(Icons.chevron_right) : null,
                  onTap: session.can('users.read') && f.identity!.id != null
                      ? () => Navigator.of(context).push(
                          MaterialPageRoute(
                            builder: (_) => IdentityScreen(
                              session: session,
                              lock: widget.lock,
                              identityId: f.identity!.id!,
                            ),
                          ),
                        )
                      : null,
                ),
              ],
              const SizedBox(height: 16),
              if (f.status == 'open' && session.can('findings.manage'))
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: FilledButton.icon(
                    key: const Key('acknowledge'),
                    onPressed: _busy ? null : _acknowledge,
                    icon: const Icon(Icons.visibility_outlined),
                    label: const Text('Acknowledge'),
                  ),
                ),
              if (f.status == 'open' && session.can('findings.manage'))
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                  child: Text(
                    'Acknowledging tells your team you are looking at it. Resolve or dismiss it on '
                    'the web console once you have checked.',
                    style: theme.textTheme.bodySmall,
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}
