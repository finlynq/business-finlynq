-- Fixed Owner roles created after this permission was introduced already get
-- it through owner provisioning. Backfill the same permission for older owners.
INSERT INTO role_permissions (organization_id, role_id, permission_key)
SELECT role.organization_id, role.id, 'tax.determinations.override'
FROM roles role
JOIN organizations organization ON organization.id = role.organization_id
WHERE role.key = 'OWNER' AND role.system_template AND organization.organization_mode = 'REAL'
ON CONFLICT (organization_id, role_id, permission_key) DO NOTHING;
