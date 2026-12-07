# WebFactory Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **User PII Isolation**: `/users/{userId}` contains email and profile data; only the authenticated owner (`request.auth.uid == userId`) or a verified admin can read or mutate it. List queries on `/users` are restricted to admins only.
2. **Project Ownership & Master Gate**: Every project in `/projects/{projectId}` has an immutable `ownerId == request.auth.uid`. Every subcollection (`/pages/{pageId}`, `/versions/{versionId}`, `/htmlChunks/{chunkId}`) enforces the Master Gate by fetching the parent project via `get()` and verifying `ownerId == request.auth.uid`.
3. **Admin RBAC Enforcement**: Templates (`/templates/{templateId}`) and global reusable components (`/components/{componentId}`) can only be created, modified, published/unpublished, or deleted by verified admins (`email_verified == true` and either bootstrapped runtime admin `javierapeoboste@gmail.com` or doc exists in `/admins/{uid}`).
4. **Published Visibility Without PII Leak**: Only `published == true` templates and global components can be read by non-admins. Draft/unpublished templates are strictly readable only by admins.
5. **Strict Schema & Temporal Integrity**: All `create` and `update` operations validate keys (`hasAll` / `hasOnly` / `affectedKeys().hasOnly()`), string sizes, array size bounds, ID regex (`^[a-zA-Z0-9_-]+$`), and server timestamps (`request.time`).

## 2. The "Dirty Dozen" Payloads (Expected PERMISSION_DENIED)
1. Unauthenticated write to `/projects/proj_1`
2. Authenticated user creating `/projects/proj_2` with spoofed `ownerId` belonging to another user
3. Authenticated user adding an extra ghost field (`isAdmin: true`) on `/users/{uid}` update
4. Non-admin verified user attempting to create a template in `/templates/tpl_1`
5. Non-admin verified user attempting to publish or delete an existing template in `/templates/tpl_1`
6. Unverified email user (`email_verified: false`) attempting admin template write even with admin email string
7. Non-owner attempting to read `/users/other_uid` (PII blanket read attempt)
8. Non-owner attempting to list all `/projects` without ownership match
9. Non-owner attempting to create a page inside `/projects/other_proj/pages/page_1`
10. Owner attempting to change immutable `ownerId` or `createdAt` on `/projects/proj_1` update
11. Attacker injecting oversized >128 char or invalid-char document ID (`/projects/../../evil`)
12. Attacker bypassing `request.time` by submitting backdated client `createdAt` timestamp
