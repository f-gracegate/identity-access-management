import 'package:flutter/material.dart';

import 'api/api_client.dart';
import 'core/app_lock.dart';
import 'core/authenticator_store.dart';
import 'core/config.dart';
import 'core/push.dart';
import 'core/session.dart';
import 'core/ui.dart';
import 'screens/auth.dart';
import 'screens/shell.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = SecureTokenStore();
  final session = Session(ApiClient(store: store));
  final lock = AppLock(store);
  final authenticator = AuthenticatorStore(store);
  await Future.wait([session.start(), lock.load(), authenticator.load()]);
  runApp(
    IdentityGuardApp(
      session: session,
      push: PushService(session),
      lock: lock,
      authenticator: authenticator,
    ),
  );
}

class IdentityGuardApp extends StatelessWidget {
  const IdentityGuardApp({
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
  Widget build(BuildContext context) {
    return SessionScope(
      session: session,
      child: MaterialApp(
        title: AppConfig.productName,
        debugShowCheckedModeBanner: false,
        theme: buildTheme(Brightness.light),
        darkTheme: buildTheme(Brightness.dark),
        home: ListenableBuilder(
          listenable: Listenable.merge([session, lock]),
          builder: (context, _) => _route(context),
        ),
      ),
    );
  }

  Widget _route(BuildContext context) {
    if (session.status == SessionStatus.starting) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    // The lock also covers the authenticator, which is reachable before signing in.
    if (lock.locked) return LockScreen(lock: lock);
    if (session.status == SessionStatus.signedOut) {
      return SignInScreen(
        key: const ValueKey('sign-in-screen'),
        session: session,
        authenticator: authenticator,
      );
    }
    final me = session.me;
    if (me == null) {
      // Offline at launch: the authenticator still works.
      return Scaffold(
        body: Builder(
          builder: (context) => Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              ErrorView(
                error: ApiException(0, 'network', "Can't reach the server. Check your connection."),
                onRetry: session.start,
              ),
              TextButton.icon(
                key: const Key('open-authenticator'),
                onPressed: () => openAuthenticator(context, authenticator),
                icon: const Icon(Icons.pin_outlined),
                label: const Text('Open the authenticator'),
              ),
            ],
          ),
        ),
      );
    }
    if (me.mustChangePassword) return ChangePasswordScreen(session: session);
    if (me.memberships.isEmpty) return NoOrganisationScreen(session: session);
    final membership = session.membership;
    if (membership == null) return OrganisationPickerScreen(session: session);
    if (membership.requireMfa && !me.mfaEnabled) {
      return MfaRequiredScreen(session: session);
    }
    return HomeShell(
      key: ValueKey('home-${session.orgId}'),
      session: session,
      push: push,
      lock: lock,
      authenticator: authenticator,
    );
  }
}
