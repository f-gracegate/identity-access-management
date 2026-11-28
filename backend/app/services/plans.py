"""Commercial plans. Proposed starting prices (GH₵), pending validation with design partners.

Enterprise contracts (dedicated or private deployment, directory integration, SLA) are priced
per agreement; only the self-serve tiers are priced here.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Plan:
    code: str
    name: str
    monthly_price_ghs: int | None
    # Console administrators (None = per contract).
    member_limit: int | None
    # Managed identities (None = per contract).
    identity_limit: int | None
    features: tuple[str, ...]
    sso: bool = True
    provisioning: bool = False
    governance: bool = False
    privileged_access: bool = False
    api_access: bool = False
    directories: bool = False
    webhooks: bool = True
    max_retention_days: int = 3650


PLANS: dict[str, Plan] = {
    "starter": Plan(
        "starter",
        "Starter",
        250,
        3,
        25,
        (
            "Up to 25 users",
            "User directory and lifecycle",
            "MFA and passkeys",
            "Basic roles and permissions",
            "Sign-in and audit history",
            "Email support",
        ),
        sso=False,
        webhooks=False,
    ),
    "business": Plan(
        "business",
        "Business",
        650,
        10,
        100,
        (
            "Up to 100 users",
            "Everything in Starter",
            "SSO for connected applications",
            "Groups and custom roles",
            "Automated onboarding and offboarding",
            "Access reviews",
            "Priority support",
        ),
        governance=True,
    ),
    "professional": Plan(
        "professional",
        "Professional",
        1_500,
        25,
        300,
        (
            "Up to 300 users",
            "Everything in Business",
            "Provisioning integrations (SCIM)",
            "Access requests and governance",
            "Privileged-access workflows",
            "Advanced audit reports",
            "API access",
        ),
        provisioning=True,
        governance=True,
        privileged_access=True,
        api_access=True,
    ),
    "enterprise": Plan(
        "enterprise",
        "Enterprise",
        None,
        None,
        None,
        (
            "Custom user and application limits",
            "Dedicated or private deployment",
            "Directory integrations (Active Directory, LDAP, Entra ID)",
            "Advanced privileged access",
            "Enterprise SLA",
            "Integration and migration support",
        ),
        provisioning=True,
        governance=True,
        privileged_access=True,
        api_access=True,
        directories=True,
    ),
}


def get_plan(code: str) -> Plan:
    return PLANS.get(code, PLANS["starter"])
