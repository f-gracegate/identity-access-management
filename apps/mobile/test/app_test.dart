import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:identity_guard/api/api_client.dart';
import 'package:identity_guard/core/app_lock.dart';
import 'package:identity_guard/core/authenticator_store.dart';
import 'package:identity_guard/core/config.dart';
import 'package:identity_guard/core/push.dart';
import 'package:identity_guard/core/session.dart';
import 'package:identity_guard/core/totp.dart';
import 'package:identity_guard/main.dart';

const orgId = '11111111-1111-1111-1111-111111111111';
const otherOrgId = '22222222-2222-2222-2222-222222222222';
const baseUrl = 'http://localhost:8400';

const adminPerms = [
  'org.read',
  'users.read',
  'users.suspend',
  'sessions.revoke',
  'access_requests.create',
  'access_requests.approve',
  'privileged_access.request',
  'privileged_access.approve',
  'policies.read',
  'changes.approve',
  'findings.read',
  'findings.manage',
];
const viewerPerms = ['org.read', 'users.read', 'findings.read'];

Map<String, dynamic> membership(String id, String name, List<String> perms) => {
  'organisation_id': id,
  'organisation_name': name,
  'role': 'security_admin',
  'role_label': 'Security administrator',
  'permissions': perms,
  'require_mfa': false,
};

Map<String, dynamic> me({List<String> perms = adminPerms, bool twoOrgs = false}) => {
  'user': {
    'id': 'u1',
    'email': 'efua@example.com',
    'username': null,
    'full_name': 'Efua Mensah',
    'is_platform_admin': false,
    'must_change_password': false,
    'mfa_enabled': true,
    'last_login_at': null,
    'created_at': DateTime.now().toIso8601String(),
  },
  'memberships': [
    membership(orgId, 'Coastal Logistics', perms),
    if (twoOrgs) membership(otherOrgId, 'Volta Health', perms),
  ],
};

const tokens = {
  'access_token': 'access-1',
  'refresh_token': 'refresh-1',
  'token_type': 'bearer',
  'expires_in': 900,
};

String ago(Duration d) => DateTime.now().subtract(d).toUtc().toIso8601String();
String inFuture(Duration d) => DateTime.now().add(d).toUtc().toIso8601String();

const ama = {'id': 'i1', 'name': 'Ama Owusu', 'email': 'ama@example.com', 'status': 'active'};
const kwame = {'id': 'u2', 'name': 'Kwame Boateng', 'email': 'kwame@example.com'};

Map<String, dynamic> accessRequest(String id, String target, {bool canDecide = true}) => {
  'id': id,
  'status': 'pending',
  'kind': 'role',
  'target': {'type': 'role', 'id': 'r-$id', 'name': target, 'privileged': true},
  'identity': ama,
  'requested_by': kwame,
  'justification': 'Month-end payroll run needs admin rights.',
  'duration_days': 7,
  'sod_conflicts': <Object>[],
  'current_step': 1,
  'steps': [
    {
      'step': 1,
      'approver_type': 'manager',
      'decision': null,
      'approvers': <Object>[],
      'decided_by': null,
      'decided_at': null,
      'comment': null,
    },
  ],
  'can_decide': canDecide,
  'created_at': ago(const Duration(minutes: 20)),
  'decided_at': null,
  'expires_at': inFuture(const Duration(days: 7)),
};

Map<String, dynamic> elevation(String id, String role, {bool canApprove = true}) => {
  'id': id,
  'kind': 'elevation',
  'status': 'pending',
  'identity': ama,
  'role': {'id': 'pr-$id', 'name': role},
  'requested_by': kwame,
  'reason': 'Patch the domain controllers tonight.',
  'ticket_ref': 'CHG-1042',
  'duration_minutes': 120,
  'approvals_required': 1,
  'approvals': <Object>[],
  'created_at': ago(const Duration(minutes: 5)),
  'expires_at': inFuture(const Duration(hours: 1)),
  'can_approve': canApprove,
};

Map<String, dynamic> change(String id, {bool canDecide = true}) => {
  'id': id,
  'kind': 'policy_change',
  'summary': 'Weaken security policy: password_min_length',
  'payload': {
    'changes': {'password_min_length': 8},
    'weakening': ['password_min_length'],
  },
  'status': 'pending',
  'requested_by': kwame,
  'decided_by': null,
  'created_at': ago(const Duration(hours: 1)),
  'expires_at': inFuture(const Duration(days: 2)),
  'can_decide': canDecide,
};

Map<String, dynamic> finding({String status = 'open'}) => {
  'id': 'f1',
  'kind': 'impossible_travel',
  'kind_label': 'Impossible travel',
  'severity': 'critical',
  'title': 'Sign-ins from two countries 10 minutes apart',
  'description': 'Ama Owusu signed in from Accra and Amsterdam within 10 minutes.',
  'recommendation': 'Check with Ama whether both sign-ins were hers.',
  'status': status,
  'occurrences': 2,
  'identity': ama,
  'application': null,
  'evidence': {'countries': 'GH, NL'},
  'first_seen_at': ago(const Duration(hours: 2)),
  'last_seen_at': ago(const Duration(minutes: 10)),
  'resolved_at': null,
  'resolved_by': null,
  'resolution_note': null,
  'is_incident': false,
};

Map<String, dynamic> identity({String status = 'active'}) => {
  'id': 'i1',
  'username': 'aowusu',
  'email': 'ama@example.com',
  'first_name': 'Ama',
  'last_name': 'Owusu',
  'display_name': 'Ama Owusu',
  'identity_type': 'employee',
  'status': status,
  'department': {'id': 'd1', 'name': 'Finance'},
  'job_title': 'Accountant',
  'manager': null,
  'privileged': false,
  'mfa_enrolled': true,
  'last_login_at': ago(const Duration(hours: 1)),
  'suspended_reason': status == 'suspended' ? 'Suspicious sign-ins' : null,
};

http.Response json(Object? body, [int status = 200]) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});

http.Response error(int status, String code, String message) => json({
  'error': {'code': code, 'message': message},
}, status);

typedef Handler = Future<http.Response?> Function(http.Request req);

/// Records the app-lock confirmations instead of asking for Face ID.
class FakeLock extends AppLock {
  FakeLock(super.prefs);

  bool allow = true;
  final reasons = <String>[];

  @override
  Future<bool> confirm(String reason) async {
    reasons.add(reason);
    return allow;
  }
}

class Harness {
  Harness(this.session, this.lock, this.authenticator, this.store);

  final Session session;
  final FakeLock lock;
  final AuthenticatorStore authenticator;
  final MemoryTokenStore store;
}

/// A fake API: the test's handler answers first, then sensible empty defaults.
MockClient fakeApi(Handler handler) => MockClient((req) async {
  final answer = await handler(req);
  if (answer != null) return answer;
  switch (req.url.path) {
    case '/api/v1/security/changes':
      return json(<Object>[]);
    case '/api/v1/notifications':
      return json({'unread': 0, 'items': <Object>[]});
  }
  return json({'items': <Object>[], 'total': 0, 'page': 1, 'page_size': 50});
});

/// Starts the app already signed in (a refresh token in secure storage).
Future<Harness> pumpSignedIn(
  WidgetTester tester,
  Handler handler, {
  Map<String, dynamic>? who,
  DateTime Function()? clock,
}) {
  final store = MemoryTokenStore()
    ..values[ApiClient.accessKey] = 'access-1'
    ..values[ApiClient.refreshKey] = 'refresh-1';
  return _pump(tester, store, (req) async {
    if (req.url.path == '/api/v1/auth/me') return json(who ?? me());
    return handler(req);
  }, clock: clock);
}

Future<Harness> _pump(
  WidgetTester tester,
  MemoryTokenStore store,
  Handler handler, {
  DateTime Function()? clock,
}) async {
  tester.view.physicalSize = const Size(430, 2200);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final session = Session(ApiClient(store: store, baseUrl: baseUrl, client: fakeApi(handler)));
  final lock = FakeLock(store);
  final authenticator = AuthenticatorStore(store, clock: clock);
  await session.start();
  await authenticator.load();
  await tester.pumpWidget(
    IdentityGuardApp(
      session: session,
      push: PushService(session),
      lock: lock,
      authenticator: authenticator,
    ),
  );
  await tester.pumpAndSettle();
  return Harness(session, lock, authenticator, store);
}

Future<void> tapTab(WidgetTester tester, String label) async {
  await tester.tap(find.descendant(of: find.byType(NavigationBar), matching: find.text(label)));
  await tester.pumpAndSettle();
}

Finder navLabel(String label) =>
    find.descendant(of: find.byType(NavigationBar), matching: find.text(label));

/// The usual inbox: one of each kind I can decide, plus one of each I can't.
Future<http.Response?> inbox(http.Request req) async {
  switch (req.url.path) {
    case '/api/v1/access-requests':
      return json({
        'items': [
          accessRequest('ar1', 'Payroll administrator'),
          accessRequest('ar2', 'Hidden role', canDecide: false),
        ],
        'total': 2,
      });
    case '/api/v1/privileged-access/requests':
      return json({
        'items': [
          elevation('e1', 'Domain admin'),
          elevation('e2', 'My own elevation', canApprove: false),
        ],
        'total': 2,
      });
    case '/api/v1/security/changes':
      return json([change('c1'), change('c2', canDecide: false)]);
  }
  return null;
}

void main() {
  test('only HTTPS, or HTTP to the developer machine, is allowed', () {
    expect(AppConfig.isAllowedBaseUrl('https://api.example.com'), isTrue);
    expect(AppConfig.isAllowedBaseUrl('http://localhost:8400'), isTrue);
    expect(AppConfig.isAllowedBaseUrl('http://10.0.2.2:8400'), isTrue);
    expect(AppConfig.isAllowedBaseUrl('http://api.example.com'), isFalse);
  });

  test('the product is Identity Guard', () {
    expect(AppConfig.productName, 'Identity Guard');
    expect(AppConfig.companyName, 'GraceGate Technologies');
  });

  test('an expired access token is refreshed once and the request retried', () async {
    final store = MemoryTokenStore()
      ..values[ApiClient.accessKey] = 'old'
      ..values[ApiClient.refreshKey] = 'refresh-0';
    var refreshes = 0;
    final client = MockClient((req) async {
      if (req.url.path.endsWith('/auth/refresh')) {
        refreshes++;
        expect(jsonDecode(req.body), {'refresh_token': 'refresh-0'});
        return json({'message': 'refreshed', 'tokens': tokens});
      }
      if (req.headers['authorization'] == 'Bearer old') {
        return error(401, 'session_expired', 'Please sign in again.');
      }
      expect(req.headers['authorization'], 'Bearer access-1');
      return json({'ok': true});
    });
    final api = ApiClient(store: store, baseUrl: baseUrl, client: client);
    expect(await api.get('/findings'), {'ok': true});
    expect(refreshes, 1);
    expect(store.values[ApiClient.refreshKey], 'refresh-1');
  });

  test('org-scoped calls carry the chosen organisation', () async {
    final seen = <String, String?>{};
    final client = MockClient((req) async {
      seen[req.url.path] = req.headers['x-organisation-id'];
      if (req.url.path.endsWith('/auth/login')) {
        expect(jsonDecode(req.body)['client'], 'mobile');
        return json({'status': 'ok', 'me': me(), 'tokens': tokens});
      }
      return json({'items': <Object>[], 'total': 0});
    });
    final session = Session(ApiClient(store: MemoryTokenStore(), baseUrl: baseUrl, client: client));
    await session.signIn('efua@example.com', 'pw');
    expect(session.orgId, orgId);
    expect(session.can('access_requests.approve'), isTrue);
    await session.api.get('/findings');
    expect(seen['/api/v1/auth/login'], isNull);
    expect(seen['/api/v1/findings'], orgId);
  });

  test('authenticator secrets are kept in secure storage and survive a restart', () async {
    final store = MemoryTokenStore();
    final a = AuthenticatorStore(store);
    await a.load();
    await a.add(
      parseOtpauthUri(
        'otpauth://totp/GitHub:ama?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        id: 'x1',
      ),
    );
    expect(store.values[AuthenticatorStore.storageKey], contains('GEZDGNBVGY3TQOJQ'));
    await expectLater(
      a.add(
        parseOtpauthUri(
          'otpauth://totp/GitHub:ama?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
          id: 'x2',
        ),
      ),
      throwsA(isA<OtpFormatException>()),
    );
    final again = AuthenticatorStore(store);
    await again.load();
    expect(again.accounts.single.issuer, 'GitHub');
  });

  testWidgets('sign in with MFA, then the approvals inbox shows what I can decide', (tester) async {
    final queries = <String, Map<String, String>>{};
    String? orgHeader;
    await _pump(tester, MemoryTokenStore(), (req) async {
      queries[req.url.path] = req.url.queryParameters;
      switch (req.url.path) {
        case '/api/v1/auth/login':
          final body = jsonDecode(req.body);
          expect(body['client'], 'mobile');
          if (body['password'] != 'right-password') {
            return error(401, 'invalid_credentials', 'Incorrect email/username or password.');
          }
          return json({'status': 'mfa_required', 'mfa_token': 'mfa-1'});
        case '/api/v1/auth/mfa/verify':
          expect(jsonDecode(req.body), {
            'mfa_token': 'mfa-1',
            'code': '123456',
            'client': 'mobile',
          });
          return json({'status': 'ok', 'me': me(), 'tokens': tokens});
        case '/api/v1/access-requests':
          orgHeader = req.headers['x-organisation-id'];
      }
      return inbox(req);
    });

    expect(find.text('Identity Guard'), findsOneWidget);
    expect(find.textContaining('GraceGate Technologies'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('identifier')), 'efua@example.com');
    await tester.enterText(find.byKey(const Key('password')), 'wrong');
    await tester.tap(find.byKey(const Key('sign-in')));
    await tester.pumpAndSettle();
    expect(find.text('Incorrect email/username or password.'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('password')), 'right-password');
    await tester.tap(find.byKey(const Key('sign-in')));
    await tester.pumpAndSettle();
    expect(find.text('Two-step verification'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('mfa-code')), '123 456');
    await tester.tap(find.text('Verify'));
    await tester.pumpAndSettle();

    for (final tab in ['Approvals', 'Alerts', 'Authenticator', 'More']) {
      expect(navLabel(tab), findsOneWidget);
    }
    expect(orgHeader, orgId);
    expect(queries['/api/v1/access-requests']?['to_approve'], 'true');
    expect(queries['/api/v1/privileged-access/requests']?['status'], 'pending');
    expect(queries['/api/v1/security/changes']?['status'], 'pending');

    expect(find.text('Payroll administrator'), findsOneWidget);
    expect(find.text('Domain admin'), findsOneWidget);
    expect(find.text('Weaken security policy: password_min_length'), findsOneWidget);
    expect(find.text('For Ama Owusu · asked by Kwame Boateng'), findsNWidgets(2));
    expect(find.text('7 days'), findsOneWidget);
    expect(find.text('2 h'), findsOneWidget);
    // Requests I can't decide (my own, or not my step) are not shown.
    expect(find.text('Hidden role'), findsNothing);
    expect(find.text('My own elevation'), findsNothing);
    expect(find.byKey(const Key('change-c2')), findsNothing);
  });

  testWidgets('approving an access request asks for Face ID first, then sends it', (tester) async {
    final posts = <String, Object?>{};
    var decided = false;
    final h = await pumpSignedIn(tester, (req) async {
      if (req.method == 'POST' && req.url.path.startsWith('/api/v1/access-requests/')) {
        posts[req.url.path] = jsonDecode(req.body);
        decided = true;
        return json({...accessRequest('ar1', 'Payroll administrator'), 'status': 'approved'});
      }
      if (decided && req.url.path == '/api/v1/access-requests') {
        return json({'items': <Object>[], 'total': 0});
      }
      return inbox(req);
    });

    await tester.tap(find.byKey(const Key('access-ar1')));
    await tester.pumpAndSettle();
    expect(find.text('Who asked'), findsOneWidget);
    expect(find.text('Kwame Boateng (kwame@example.com)'), findsOneWidget);
    expect(find.text('Ama Owusu (ama@example.com)'), findsOneWidget);
    expect(find.text('Month-end payroll run needs admin rights.'), findsOneWidget);
    expect(find.text('7 days'), findsOneWidget);
    expect(find.text('Manager · Waiting (you)'), findsOneWidget);

    await tester.tap(find.byKey(const Key('approve')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('decision-comment')), 'Looks right');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();

    expect(h.lock.reasons, hasLength(1));
    expect(posts, {
      '/api/v1/access-requests/ar1/approve': {'approve': true, 'comment': 'Looks right'},
    });
    expect(find.text('Approved.'), findsOneWidget);
    expect(find.text('Payroll administrator'), findsNothing);
  });

  testWidgets('rejecting needs a reason, and nothing is sent without Face ID', (tester) async {
    final posts = <String, Object?>{};
    final h = await pumpSignedIn(tester, (req) async {
      if (req.method == 'POST') {
        posts[req.url.path] = jsonDecode(req.body);
        return json(accessRequest('ar1', 'Payroll administrator'));
      }
      return inbox(req);
    });

    await tester.tap(find.byKey(const Key('access-ar1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reject')));
    await tester.pumpAndSettle();
    expect(find.text('Reason (required)'), findsOneWidget);
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pump();
    expect(find.text('Give a reason (at least 3 characters).'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('decision-comment')), 'Not needed for this role');
    h.lock.allow = false;
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();
    expect(find.text("Nothing was sent: we couldn't confirm it's you."), findsOneWidget);
    expect(posts, isEmpty);

    h.lock.allow = true;
    await tester.tap(find.byKey(const Key('reject')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('decision-comment')), 'Not needed for this role');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();
    expect(posts, {
      '/api/v1/access-requests/ar1/reject': {
        'approve': false,
        'comment': 'Not needed for this role',
      },
    });
    expect(h.lock.reasons, hasLength(2));
  });

  testWidgets('privileged elevation shows how long, and approve/reject send a comment', (
    tester,
  ) async {
    final posts = <String, Object?>{};
    await pumpSignedIn(tester, (req) async {
      if (req.method == 'POST') {
        posts[req.url.path] = jsonDecode(req.body);
        return json(elevation('e1', 'Domain admin'));
      }
      return inbox(req);
    });

    await tester.tap(find.byKey(const Key('elevation-e1')));
    await tester.pumpAndSettle();
    expect(find.text('Patch the domain controllers tonight.'), findsOneWidget);
    expect(find.text('2 h'), findsOneWidget);
    expect(find.text('CHG-1042'), findsOneWidget);
    expect(find.text('0 of 1'), findsOneWidget);

    await tester.tap(find.byKey(const Key('reject')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('decision-comment')), 'No');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pump();
    expect(find.text('Give a reason (at least 3 characters).'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('decision-comment')), 'No ticket approved');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();
    expect(posts, {
      '/api/v1/privileged-access/requests/e1/reject': {'comment': 'No ticket approved'},
    });
  });

  testWidgets('approving a critical change needs my password', (tester) async {
    final posts = <String, Object?>{};
    await pumpSignedIn(tester, (req) async {
      if (req.method == 'POST') {
        posts[req.url.path] = jsonDecode(req.body);
        return json({...change('c1'), 'status': 'approved'});
      }
      return inbox(req);
    });

    await tester.tap(find.byKey(const Key('change-c1')));
    await tester.pumpAndSettle();
    expect(find.text('This weakens security: Password min length.'), findsOneWidget);
    expect(find.text('Password min length'), findsOneWidget);

    await tester.tap(find.byKey(const Key('approve')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pump();
    expect(find.text('Enter your password to approve this change.'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('decision-password')), 'my-password');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();
    expect(posts, {
      '/api/v1/security/changes/c1/decide': {
        'approve': true,
        'comment': null,
        'password': 'my-password',
      },
    });
  });

  testWidgets('a wrong password is reported', (tester) async {
    await pumpSignedIn(tester, (req) async {
      if (req.method == 'POST') {
        return error(
          403,
          'reauthentication_required',
          'Confirm your password to make this change.',
        );
      }
      return inbox(req);
    });
    await tester.tap(find.byKey(const Key('change-c1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('approve')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('decision-password')), 'wrong');
    await tester.tap(find.byKey(const Key('confirm-decision')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm your password to make this change.'), findsOneWidget);
    expect(find.byKey(const Key('approve')), findsOneWidget);
  });

  testWidgets('alerts list critical and high findings; acknowledge one', (tester) async {
    Map<String, String>? query;
    Object? patch;
    var status = 'open';
    await pumpSignedIn(tester, (req) async {
      if (req.url.path == '/api/v1/findings') {
        query = req.url.queryParameters;
        return json({
          'items': [finding(status: status)],
          'total': 1,
        });
      }
      if (req.url.path == '/api/v1/findings/f1') {
        if (req.method == 'PATCH') {
          patch = jsonDecode(req.body);
          status = 'acknowledged';
        }
        return json(finding(status: status));
      }
      return null;
    });

    await tapTab(tester, 'Alerts');
    expect(query?['severity'], 'critical,high');
    expect(query?['status'], 'open,acknowledged');
    expect(find.textContaining('risk indicator, not proof'), findsOneWidget);
    expect(find.text('Sign-ins from two countries 10 minutes apart'), findsOneWidget);
    expect(find.text('Critical'), findsOneWidget);

    await tester.tap(find.byKey(const Key('finding-f1')));
    await tester.pumpAndSettle();
    expect(find.textContaining('risk indicator, not proof'), findsOneWidget);
    expect(find.text('Check with Ama whether both sign-ins were hers.'), findsOneWidget);
    expect(find.text('GH, NL'), findsOneWidget);
    await tester.tap(find.byKey(const Key('acknowledge')));
    await tester.pumpAndSettle();
    expect(patch, {'status': 'acknowledged'});
    expect(find.byKey(const Key('acknowledge')), findsNothing);
    expect(find.text('Acknowledged'), findsOneWidget);
  });

  testWidgets('emergency actions: suspend now and end all sessions, behind Face ID', (
    tester,
  ) async {
    final posts = <String, Object?>{};
    var suspended = false;
    final h = await pumpSignedIn(tester, (req) async {
      switch (req.url.path) {
        case '/api/v1/findings':
          return json({
            'items': [finding()],
            'total': 1,
          });
        case '/api/v1/findings/f1':
          return json(finding());
        case '/api/v1/identities/i1':
          return json(identity(status: suspended ? 'suspended' : 'active'));
        case '/api/v1/identities/i1/suspend':
          posts[req.url.path] = jsonDecode(req.body);
          suspended = true;
          return json(identity(status: 'suspended'));
        case '/api/v1/identities/i1/sessions/revoke-all':
          posts[req.url.path] = req.body;
          return json({'message': 'All sessions ended.'});
      }
      return null;
    });

    await tapTab(tester, 'Alerts');
    await tester.tap(find.byKey(const Key('finding-f1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('finding-identity')));
    await tester.pumpAndSettle();
    expect(find.text('Accountant'), findsOneWidget);
    expect(find.text('Finance'), findsOneWidget);

    // End all sessions: confirm dialog, then Face ID.
    await tester.tap(find.byKey(const Key('revoke-sessions')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('confirm-revoke')));
    await tester.pumpAndSettle();
    expect(posts.keys, ['/api/v1/identities/i1/sessions/revoke-all']);
    expect(h.lock.reasons, hasLength(1));
    expect(find.text('All sessions ended.'), findsOneWidget);

    // Suspend: a reason is required.
    await tester.tap(find.byKey(const Key('suspend')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('confirm-suspend')));
    await tester.pump();
    expect(find.text('Give a reason (at least 3 characters).'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('suspend-reason')), 'Impossible travel sign-ins');
    await tester.tap(find.byKey(const Key('confirm-suspend')));
    await tester.pumpAndSettle();
    expect(posts['/api/v1/identities/i1/suspend'], {'reason': 'Impossible travel sign-ins'});
    expect(h.lock.reasons, hasLength(2));
    expect(find.text('Suspended'), findsWidgets);
    expect(find.byKey(const Key('suspend')), findsNothing);
  });

  testWidgets('people search opens a person', (tester) async {
    Map<String, String>? query;
    await pumpSignedIn(tester, (req) async {
      if (req.url.path == '/api/v1/identities') {
        query = req.url.queryParameters;
        return json({
          'items': [identity()],
          'total': 1,
        });
      }
      if (req.url.path == '/api/v1/identities/i1') return json(identity());
      return null;
    });
    await tapTab(tester, 'Alerts');
    await tester.tap(find.byKey(const Key('people-search-open')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('people-search')), 'ama');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(query?['q'], 'ama');
    await tester.tap(find.byKey(const Key('identity-i1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('suspend')), findsOneWidget);
  });

  testWidgets('without the permissions, approvals and emergency actions are hidden', (
    tester,
  ) async {
    await pumpSignedIn(tester, (req) async {
      switch (req.url.path) {
        case '/api/v1/findings':
          return json({
            'items': [finding()],
            'total': 1,
          });
        case '/api/v1/findings/f1':
          return json(finding());
        case '/api/v1/identities/i1':
          return json(identity());
      }
      return null;
    }, who: me(perms: viewerPerms));

    expect(navLabel('Approvals'), findsNothing);
    expect(navLabel('Authenticator'), findsOneWidget);
    await tester.tap(find.byKey(const Key('finding-f1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('acknowledge')), findsNothing);
    await tester.tap(find.byKey(const Key('finding-identity')));
    await tester.pumpAndSettle();
    expect(find.text('Ama Owusu'), findsOneWidget);
    expect(find.byKey(const Key('suspend')), findsNothing);
    expect(find.byKey(const Key('revoke-sessions')), findsNothing);
  });

  testWidgets('authenticator: add from an otpauth link, copy the code, remove it', (tester) async {
    final clipboard = <String>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (
      call,
    ) async {
      if (call.method == 'Clipboard.setData') {
        clipboard.add((call.arguments as Map)['text'] as String);
      }
      return null;
    });
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    final time = DateTime.fromMillisecondsSinceEpoch(59000);
    final h = await pumpSignedIn(tester, (req) async => null, clock: () => time);

    await tapTab(tester, 'Authenticator');
    expect(find.text('No accounts yet'), findsOneWidget);
    await tester.tap(find.byKey(const Key('add-account')));
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byKey(const Key('otp-input')),
      'otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&counter=1',
    );
    await tester.tap(find.byKey(const Key('save-account')));
    await tester.pumpAndSettle();
    expect(find.textContaining('HOTP'), findsOneWidget);

    await tester.enterText(
      find.byKey(const Key('otp-input')),
      'otpauth://totp/GitHub:ama@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub',
    );
    await tester.pump();
    await tester.tap(find.byKey(const Key('save-account')));
    await tester.pumpAndSettle();

    final account = h.authenticator.accounts.single;
    expect(find.text('GitHub'), findsOneWidget);
    expect(find.text('ama@example.com'), findsOneWidget);
    // RFC 6238 seed at T = 59 s.
    expect(find.text('287 082'), findsOneWidget);
    expect(find.text('1'), findsOneWidget);
    expect(h.store.values[AuthenticatorStore.storageKey], contains(account.secret));

    await tester.tap(find.byKey(Key('code-${account.id}')));
    await tester.pumpAndSettle();
    expect(clipboard, ['287082']);
    expect(find.text('Code copied.'), findsOneWidget);

    await tester.tap(find.byKey(Key('delete-${account.id}')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('confirm-delete')));
    await tester.pumpAndSettle();
    expect(h.authenticator.accounts, isEmpty);
    expect(find.text('No accounts yet'), findsOneWidget);
  });

  testWidgets('authenticator: a typed setup key needs an account name', (tester) async {
    final h = await pumpSignedIn(tester, (req) async => null);
    await tapTab(tester, 'Authenticator');
    await tester.tap(find.byKey(const Key('add-account')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('otp-input')), 'gezd gnbv gy3t qojq');
    await tester.tap(find.byKey(const Key('save-account')));
    await tester.pumpAndSettle();
    expect(find.text('Enter the account name, such as your email.'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('otp-label')), 'ama@example.com');
    await tester.enterText(find.byKey(const Key('otp-issuer')), 'Payroll');
    await tester.tap(find.byKey(const Key('save-account')));
    await tester.pumpAndSettle();
    expect(h.authenticator.accounts.single.issuer, 'Payroll');
    expect(h.authenticator.accounts.single.secret, 'GEZDGNBVGY3TQOJQ');
  });

  testWidgets('the authenticator opens from the sign-in screen, without signing in', (
    tester,
  ) async {
    await _pump(tester, MemoryTokenStore(), (req) async => null);
    expect(find.text('Sign in'), findsWidgets);
    await tester.tap(find.byKey(const Key('open-authenticator')));
    await tester.pumpAndSettle();
    expect(find.text('No accounts yet'), findsOneWidget);
  });

  testWidgets('More shows my account, the organisation, and the GraceGate credit', (tester) async {
    await pumpSignedIn(tester, (req) async => null);
    await tapTab(tester, 'More');
    expect(find.text('Efua Mensah'), findsOneWidget);
    expect(find.text('efua@example.com'), findsOneWidget);
    expect(find.text('Coastal Logistics'), findsOneWidget);
    expect(find.text('Push is not set up in this build'), findsOneWidget);
    expect(find.textContaining('GraceGate Technologies'), findsOneWidget);
  });

  testWidgets('with several organisations the person picks one first', (tester) async {
    final headers = <String?>[];
    final h = await pumpSignedIn(tester, (req) async {
      if (req.url.path == '/api/v1/access-requests') headers.add(req.headers['x-organisation-id']);
      return null;
    }, who: me(twoOrgs: true));

    expect(find.text('Choose an organisation'), findsOneWidget);
    await tester.tap(find.byKey(const Key('org-$otherOrgId')));
    await tester.pumpAndSettle();
    expect(h.session.orgId, otherOrgId);
    expect(headers, [otherOrgId]);
    expect(find.text('Nothing waiting for you'), findsOneWidget);
  });

  testWidgets('a notification link opens the request it is about', (tester) async {
    final h = await pumpSignedIn(tester, (req) async {
      if (req.url.path == '/api/v1/privileged-access/requests/e9') {
        return json(elevation('e9', 'Database owner'));
      }
      return null;
    });
    h.session.openLink('/privileged/e9');
    await tester.pumpAndSettle();
    expect(find.text('Database owner'), findsWidgets);
    expect(find.byKey(const Key('approve')), findsOneWidget);
  });
}
