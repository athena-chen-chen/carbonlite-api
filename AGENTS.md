# CarbonLite agent instructions — Backend (NestJS API)

These rules apply to every agent and contributor working in this repository.
They grant no operational authorization: deployments, migrations on hosted
databases, pushes and merges still need explicit Founder approval.

## Backward compatibility (permanent principle and release gate, Founder decision 2026-12-08)

Backward compatibility is a mandatory engineering principle and release gate for
CarbonLite. Existing legitimate users must not lose previously available
functionality simply because CarbonLite introduces new features, security
controls, authorization policies, database migrations, or commercial plans.

### Requirements

1. Preserve existing user accounts, passwords, roles, memberships, ownership,
   settings, and historical data.
2. Preserve previously available functionality for eligible existing users
   unless an explicitly approved security, privacy, legal, or product
   requirement prevents it.
3. Prefer reasonable quotas and usage limits over unnecessarily disabling
   existing functionality.
4. New authorization policies must include a safe migration strategy for
   existing users and organizations.
5. Database migrations must consider existing records, missing fields, default
   values, and rollback compatibility.
6. API changes must preserve compatibility with the currently deployed frontend
   and backend versions during staged releases.
7. Do not force existing users to register again, create new organizations, or
   repeat onboarding without explicit Founder approval.
8. Never weaken tenant isolation, consent requirements, security controls, or
   abuse prevention to achieve backward compatibility.
9. Any unavoidable breaking change requires all of:
   - documented justification;
   - existing-user impact assessment;
   - migration strategy;
   - user communication plan;
   - regression tests;
   - explicit Founder approval.

### Mandatory release gate

Before every Production release, verify:

- existing user login and permissions;
- existing organization compatibility;
- existing data accessibility;
- previously available core functionality;
- new user onboarding;
- frontend/backend compatibility;
- database migration compatibility;
- security and authorization behavior;
- rollback readiness.

Test both legacy accounts and newly created accounts. Mocked API tests alone
are insufficient for verifying real Production compatibility. Any unapproved
backward compatibility regression is a release blocker.
