/// Typed views over the console API's JSON. Only the fields the app uses are mapped.
library;

typedef Json = Map<String, dynamic>;

DateTime? _date(Object? v) => v == null ? null : DateTime.tryParse(v as String)?.toLocal();

List<Json> _list(Object? v) => (v as List? ?? const []).cast<Json>();

class Membership {
  Membership(Json j)
    : organisationId = j['organisation_id'] as String,
      organisationName = j['organisation_name'] as String,
      role = j['role'] as String? ?? '',
      roleLabel = j['role_label'] as String,
      permissions = (j['permissions'] as List).cast<String>().toSet(),
      requireMfa = j['require_mfa'] as bool? ?? false;

  final String organisationId;
  final String organisationName;
  final String role;
  final String roleLabel;
  final Set<String> permissions;
  final bool requireMfa;
}

class Me {
  Me(Json j)
    : id = j['user']['id'] as String,
      email = j['user']['email'] as String,
      username = j['user']['username'] as String?,
      fullName = j['user']['full_name'] as String,
      mustChangePassword = j['user']['must_change_password'] as bool,
      mfaEnabled = j['user']['mfa_enabled'] as bool,
      memberships = _list(j['memberships']).map(Membership.new).toList();

  final String id;
  final String email;
  final String? username;
  final String fullName;
  final bool mustChangePassword;
  final bool mfaEnabled;
  final List<Membership> memberships;

  String get firstName => fullName.trim().split(' ').first;
}

/// A short reference to a person: a console user (`user_brief`) or a directory identity
/// (`identity_brief`).
class Person {
  Person(Json j)
    : id = j['id'] as String?,
      name = j['name'] as String? ?? j['email'] as String? ?? 'Someone',
      email = j['email'] as String?,
      status = j['status'] as String?;

  final String? id;
  final String name;
  final String? email;
  final String? status;

  static Person? maybe(Object? v) => v is Json ? Person(v) : null;
}

enum ApprovalKind { access, elevation, change }

/// One step of an access request's approval chain.
class ApprovalStep {
  ApprovalStep(Json j)
    : step = (j['step'] as num? ?? 1).toInt(),
      approverType = j['approver_type'] as String? ?? '',
      decision = j['decision'] as String?,
      decidedBy = Person.maybe(j['decided_by']);

  final int step;
  final String approverType;
  final String? decision;
  final Person? decidedBy;
}

/// Something waiting for this person's decision: an access request, a privileged elevation or a
/// critical change that needs a second administrator. Shown the same way: who asked, what, why
/// and for how long.
class Approval {
  Approval.access(Json j)
    : kind = ApprovalKind.access,
      id = j['id'] as String,
      status = j['status'] as String? ?? 'pending',
      what = (j['target'] as Json?)?['name'] as String? ?? 'Access',
      whatType = (j['target'] as Json?)?['type'] == 'role' ? 'Role' : 'Application access',
      privileged = (j['target'] as Json?)?['privileged'] as bool? ?? false,
      forWhom = Person.maybe(j['identity']),
      requestedBy = Person.maybe(j['requested_by']),
      why = j['justification'] as String? ?? '',
      howLong = _days(j['duration_days']),
      ticket = null,
      conflicts = _list(j['sod_conflicts']).map((c) => c['rule'] as String? ?? '').toList(),
      steps = _list(j['steps']).map(ApprovalStep.new).toList(),
      currentStep = (j['current_step'] as num?)?.toInt(),
      approvalsDone = 0,
      approvalsRequired = 0,
      changeKind = null,
      payload = const {},
      canDecide = j['can_decide'] as bool? ?? false,
      createdAt = _date(j['created_at']) ?? DateTime.now(),
      expiresAt = _date(j['expires_at']);

  Approval.elevation(Json j)
    : kind = ApprovalKind.elevation,
      id = j['id'] as String,
      status = j['status'] as String? ?? 'pending',
      what = (j['role'] as Json?)?['name'] as String? ?? 'Privileged role',
      whatType = j['kind'] == 'break_glass' ? 'Break-glass access' : 'Privileged elevation',
      privileged = true,
      forWhom = Person.maybe(j['identity']),
      requestedBy = Person.maybe(j['requested_by']),
      why = j['reason'] as String? ?? '',
      howLong = _minutes(j['duration_minutes']),
      ticket = j['ticket_ref'] as String?,
      conflicts = const [],
      steps = const [],
      currentStep = null,
      approvalsDone = (j['approvals'] as List? ?? const []).length,
      approvalsRequired = (j['approvals_required'] as num? ?? 1).toInt(),
      changeKind = null,
      payload = const {},
      canDecide = j['can_approve'] as bool? ?? false,
      createdAt = _date(j['created_at']) ?? DateTime.now(),
      expiresAt = _date(j['expires_at']);

  Approval.change(Json j)
    : kind = ApprovalKind.change,
      id = j['id'] as String,
      status = j['status'] as String? ?? 'pending',
      what = j['summary'] as String? ?? 'Critical change',
      whatType = 'Critical change',
      privileged = true,
      forWhom = null,
      requestedBy = Person.maybe(j['requested_by']),
      why = '',
      howLong = 'Permanent until changed back',
      ticket = null,
      conflicts = const [],
      steps = const [],
      currentStep = null,
      approvalsDone = 0,
      approvalsRequired = 0,
      changeKind = j['kind'] as String?,
      payload = j['payload'] as Json? ?? const {},
      canDecide = j['can_decide'] as bool? ?? false,
      createdAt = _date(j['created_at']) ?? DateTime.now(),
      expiresAt = _date(j['expires_at']);

  final ApprovalKind kind;
  final String id;
  final String status;

  /// What is being asked for: a role, an application entitlement or a change summary.
  final String what;
  final String whatType;
  final bool privileged;

  /// Whose access changes (null for critical changes).
  final Person? forWhom;
  final Person? requestedBy;
  final String why;
  final String howLong;
  final String? ticket;

  /// Separation-of-duties rules the request breaks.
  final List<String> conflicts;
  final List<ApprovalStep> steps;
  final int? currentStep;
  final int approvalsDone;
  final int approvalsRequired;
  final String? changeKind;
  final Json payload;
  final bool canDecide;
  final DateTime createdAt;
  final DateTime? expiresAt;

  bool get pending => status == 'pending';

  static String _days(Object? v) {
    final d = (v as num?)?.toInt();
    if (d == null) return 'Until removed';
    return d == 1 ? '1 day' : '$d days';
  }

  static String _minutes(Object? v) {
    final m = (v as num? ?? 0).toInt();
    if (m < 60) return '$m min';
    final h = m ~/ 60;
    final rest = m % 60;
    return rest == 0 ? '$h h' : '$h h $rest min';
  }
}

/// A security finding: a risk indicator from the posture checks, not proof of compromise.
class Finding {
  Finding(Json j)
    : id = j['id'] as String,
      kind = j['kind'] as String? ?? '',
      kindLabel = j['kind_label'] as String? ?? j['kind'] as String? ?? '',
      severity = j['severity'] as String? ?? 'medium',
      title = j['title'] as String? ?? '',
      description = j['description'] as String? ?? '',
      recommendation = j['recommendation'] as String?,
      status = j['status'] as String? ?? 'open',
      occurrences = (j['occurrences'] as num? ?? 1).toInt(),
      identity = Person.maybe(j['identity']),
      application = (j['application'] as Json?)?['name'] as String?,
      evidence = j['evidence'] is Map ? (j['evidence'] as Map).cast<String, dynamic>() : const {},
      firstSeenAt = _date(j['first_seen_at']),
      lastSeenAt = _date(j['last_seen_at']) ?? DateTime.now();

  final String id;
  final String kind;
  final String kindLabel;
  final String severity;
  final String title;
  final String description;
  final String? recommendation;
  final String status;
  final int occurrences;
  final Person? identity;
  final String? application;
  final Json evidence;
  final DateTime? firstSeenAt;
  final DateTime lastSeenAt;
}

/// A person in the organisation's directory.
class Identity {
  Identity(Json j)
    : id = j['id'] as String,
      displayName = j['display_name'] as String? ?? j['email'] as String? ?? '',
      email = j['email'] as String? ?? '',
      username = j['username'] as String?,
      status = j['status'] as String? ?? 'active',
      identityType = j['identity_type'] as String? ?? 'employee',
      jobTitle = j['job_title'] as String?,
      department = (j['department'] as Json?)?['name'] as String?,
      manager = Person.maybe(j['manager']),
      privileged = j['privileged'] as bool? ?? false,
      mfaEnrolled = j['mfa_enrolled'] as bool? ?? false,
      lastLoginAt = _date(j['last_login_at']),
      suspendedReason = j['suspended_reason'] as String?;

  final String id;
  final String displayName;
  final String email;
  final String? username;
  final String status;
  final String identityType;
  final String? jobTitle;
  final String? department;
  final Person? manager;
  final bool privileged;
  final bool mfaEnrolled;
  final DateTime? lastLoginAt;
  final String? suspendedReason;

  bool get canBeSuspended => status != 'suspended' && status != 'deactivated';
}

class AppNotification {
  AppNotification(Json j)
    : title = j['title'] as String,
      body = j['body'] as String? ?? '',
      link = j['link'] as String?,
      severity = j['severity'] as String? ?? 'info',
      read = j['read'] as bool? ?? false,
      organisationId = j['organisation_id'] as String?,
      createdAt = _date(j['created_at'])!;

  final String title;
  final String body;
  final String? link;
  final String severity;
  final bool read;
  final String? organisationId;
  final DateTime createdAt;
}
