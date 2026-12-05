/**
 * Employee photos. The image lives in the platform document store (type "image", attached to
 * the employee); the employee record keeps `profile_photo_path = "document:<id>"` and the page
 * shows it through a short-lived signed download link.
 */
import { Avatar, FileButton, Stack, Text, UnstyledButton } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { SignedUrl, type Employee } from '@mom/contracts';
import { api, describeError } from '../api/client';
import { useUploadDocument } from '../api/platform';
import { useSession } from '../api/session';
import { notifyError } from '../lib/forms';
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from './FormParts';
import { useRun } from './WorkforceParts';

const PREFIX = 'document:';
const documentId = (path: string | null) =>
  path?.startsWith(PREFIX) ? path.slice(PREFIX.length) : null;

function usePhotoUrl(path: string | null) {
  const { organizationId } = useSession();
  const id = documentId(path);
  return useQuery({
    queryKey: ['employee-photo', organizationId, id],
    enabled: Boolean(organizationId && id),
    staleTime: 4 * 60_000,
    queryFn: () => api(`/api/v1/documents/${id}/download`, { schema: SignedUrl }),
  });
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');

export function EmployeeAvatar({ employee, size = 64 }: { employee: Employee; size?: number }) {
  const url = usePhotoUrl(employee.profile_photo_path);
  return (
    <Avatar src={url.data?.url ?? null} size={size} radius="md" color="blue">
      {initials(employee.display_name)}
    </Avatar>
  );
}

/** Avatar that uploads a new photo on click (needs employee update + document create). */
export function EmployeePhotoUpload({ employee }: { employee: Employee }) {
  const upload = useUploadDocument();
  const { submit } = useRun();
  const send = async (file: File | null) => {
    if (!file) return;
    if (!IMAGE_TYPES.split(',').includes(file.type))
      return notifyError('Use a PNG, JPEG or WebP image');
    if (file.size > MAX_IMAGE_BYTES) return notifyError('The photo must be 5 MB or smaller');
    try {
      const document = await upload.mutateAsync({
        file,
        metadata: {
          title: `Photo · ${employee.employee_number}`,
          document_type: 'image',
          site_id: employee.primary_site_id,
          entity_type: 'employee',
          entity_id: employee.id,
          metadata: { employee_number: employee.employee_number, purpose: 'profile_photo' },
        },
      });
      await submit(
        {
          path: `/employees/${employee.id}`,
          method: 'PATCH',
          body: { profile_photo_path: `${PREFIX}${document.id}` },
          version: employee.version,
        },
        'Photo updated',
      );
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <FileButton accept={IMAGE_TYPES} onChange={(f) => void send(f)}>
      {(props) => (
        <UnstyledButton {...props} disabled={upload.isPending} title="Change photo">
          <Stack gap={2} align="center">
            <EmployeeAvatar employee={employee} />
            <Text size="xs" c="dimmed">
              {upload.isPending ? 'Uploading…' : 'Change photo'}
            </Text>
          </Stack>
        </UnstyledButton>
      )}
    </FileButton>
  );
}
