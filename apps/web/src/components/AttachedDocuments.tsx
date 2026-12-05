/** Documents attached to one record (platform document store, entity_type + entity_id). */
import { useState } from 'react';
import {
  Anchor,
  Button,
  FileButton,
  Group,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  type SelectProps,
} from '@mantine/core';
import { DOCUMENT_TYPES, SignedUrl, type DocumentType } from '@mom/contracts';
import { useAccess } from '../api/access';
import { api, describeError } from '../api/client';
import { downloadDocument, useDocuments, useUploadDocument } from '../api/platform';
import { notifyError, notifySuccess } from '../lib/forms';
import { QueryState } from './QueryState';
import { StatusBadge } from './StatusBadge';

export function AttachedDocuments({
  entityType,
  entityId,
  siteId,
  metadata = {},
  hint,
  defaultType = 'manual',
}: {
  entityType: string;
  entityId: string;
  siteId: string | null;
  metadata?: Record<string, string>;
  hint: string;
  defaultType?: DocumentType;
}) {
  const access = useAccess();
  const documents = useDocuments({ entityType, entityId });
  const upload = useUploadDocument();
  const [title, setTitle] = useState('');
  const [type, setType] = useState<DocumentType>(defaultType);
  const [progress, setProgress] = useState<number | null>(null);
  const rows = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const canUpload = access.can('organization.document.create', siteId);
  const send = async (file: File) => {
    try {
      setProgress(0);
      await upload.mutateAsync({
        file,
        metadata: {
          title: title.trim() || file.name,
          document_type: type,
          site_id: siteId,
          entity_type: entityType,
          entity_id: entityId,
          metadata,
        },
        onProgress: setProgress,
      });
      notifySuccess('Document uploaded');
      setTitle('');
    } catch (error) {
      notifyError(describeError(error));
    } finally {
      setProgress(null);
    }
  };
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        {hint}
      </Text>
      {canUpload && (
        <Group align="flex-end">
          <TextInput
            label="Title"
            placeholder="Defaults to the file name"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            w={280}
          />
          <Select
            label="Type"
            data={Object.entries(DOCUMENT_TYPES).map(([value, label]) => ({ value, label }))}
            value={type}
            onChange={(v) => setType((v as DocumentType) ?? defaultType)}
            w={180}
          />
          <FileButton onChange={(f) => f && void send(f)}>
            {(props) => (
              <Button {...props} loading={upload.isPending}>
                {progress !== null ? `Uploading ${progress}%` : 'Upload file'}
              </Button>
            )}
          </FileButton>
        </Group>
      )}
      <QueryState isLoading={documents.isLoading} error={documents.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No documents attached.</Text>
        ) : (
          <Table verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Title</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>File</Table.Th>
                <Table.Th>Version</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>{d.title}</Table.Td>
                  <Table.Td>{DOCUMENT_TYPES[d.document_type]}</Table.Td>
                  <Table.Td>{d.current_version?.original_file_name ?? '–'}</Table.Td>
                  <Table.Td>
                    {d.current_version ? `v${d.current_version.version_no}` : '–'}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={d.status} />
                  </Table.Td>
                  <Table.Td>
                    {d.current_version && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          void downloadDocument(d).catch((e: unknown) =>
                            notifyError(describeError(e)),
                          )
                        }
                      >
                        Download
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {documents.hasNextPage && (
          <Button variant="default" onClick={() => void documents.fetchNextPage()}>
            Load more
          </Button>
        )}
      </QueryState>
    </Stack>
  );
}

/** Choose one of the documents attached to a record (e.g. a scanned certificate). */
export function AttachedDocumentPicker({
  entityType,
  entityId,
  value,
  onChange,
  ...props
}: Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  entityType: string;
  entityId: string;
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const documents = useDocuments({ entityType, entityId });
  const rows = documents.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Select
      clearable
      searchable
      placeholder={rows.length ? 'No document' : 'Upload it under Documents first'}
      {...props}
      data={rows.map((d) => ({
        value: d.id,
        label: `${d.title} (${DOCUMENT_TYPES[d.document_type]})`,
      }))}
      value={value}
      onChange={onChange}
    />
  );
}

/** "Open" link for a document id (signed download link in a new tab). */
export function DocumentLink({
  documentId,
  children = 'Open',
}: {
  documentId: string;
  children?: string;
}) {
  return (
    <Anchor
      size="xs"
      onClick={() =>
        void api(`/api/v1/documents/${documentId}/download`, { schema: SignedUrl })
          .then((link) => window.open(link.url, '_blank', 'noopener'))
          .catch((e: unknown) => notifyError(describeError(e)))
      }
    >
      {children}
    </Anchor>
  );
}
