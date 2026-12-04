-- Supabase Storage buckets for the MOM platform core (docs/DEV_SECTIONS/A-platform-core.md §5).
-- Run once per Supabase project in the SQL editor (idempotent).
--
-- Both buckets are PRIVATE. The browser never talks to Storage with its own
-- rights: organization-service checks permissions, builds the object path
-- (<organization_id>/documents/<document_id>/v<n>/<file>) and hands out
-- short-lived signed URLs created with the service-role key (server side only).
-- That is why there are deliberately NO storage.objects policies for the
-- `anon` / `authenticated` roles: a leaked path or a crafted request with a
-- user JWT cannot read or write any object.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('mom-documents', 'mom-documents', false, 52428800, ARRAY[
     'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml',
     'text/plain', 'text/csv', 'application/zip',
     'application/msword',
     'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
     'application/vnd.ms-excel',
     'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
     'application/vnd.ms-powerpoint',
     'application/vnd.openxmlformats-officedocument.presentationml.presentation',
     'application/dxf', 'model/step', 'model/iges', 'application/octet-stream'
   ]),
  ('mom-images', 'mom-images', false, 5242880, ARRAY['image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = false,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Verification: both buckets private, and no client-facing policies on their objects.
SELECT id, public, file_size_limit FROM storage.buckets WHERE id IN ('mom-documents', 'mom-images');
SELECT policyname, roles, cmd
  FROM pg_policies
 WHERE schemaname = 'storage' AND tablename = 'objects'
   AND (qual LIKE '%mom-documents%' OR qual LIKE '%mom-images%'
        OR with_check LIKE '%mom-documents%' OR with_check LIKE '%mom-images%');
-- Expect zero rows from the second query.
