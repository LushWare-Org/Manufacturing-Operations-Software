/** Documents: upload (two-step, signed URL), versions, download, archive/restore. */
import { useEffect, useState } from 'react';
import {
  Button,
  Drawer,
  FileInput,
  Group,
  Modal,
  Progress,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import {
  DOCUMENT_MIME_TYPES,
  DOCUMENT_TYPES,
  MAX_DOCUMENT_BYTES,
  type Document,
  type DocumentType,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSites } from '../api/hooks';
import {
  downloadDocument,
  useDocument,
  useDocumentAction,
  useDocuments,
  useUploadDocument,
} from '../api/platform';
import { useSession } from '../api/session';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, options } from '../lib/labels';

const ACCEPT = DOCUMENT_MIME_TYPES.join(',');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function checkFile(file: File | null): string | null {
  if (!file) return 'Choose a file';
  if (file.size > MAX_DOCUMENT_BYTES) return 'Files can be at most 50 MB';
  if (file.type && !(DOCUMENT_MIME_TYPES as readonly string[]).includes(file.type))
    return 'This file type is not allowed';
  return null;
}

/** Bar shown while the bytes go to storage; the last step (verify) shows as 100 %. */
function UploadProgress({ percent }: { percent: number | null }) {
  if (percent === null) return null;
  return (
    <Stack gap={4}>
      <Progress value={percent} animated={percent < 100} aria-label="Upload progress" />
      <Text size="xs" c="dimmed">
        {percent < 100 ? `Uploading… ${percent} %` : 'Verifying upload…'}
      </Text>
    </Stack>
  );
}

function UploadModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const upload = useUploadDocument();
  const sites = useSites();
  const access = useAccess();
  const session = useSession();
  const [title, setTitle] = useState('');
  const [type, setType] = useState<DocumentType>('general');
  const [description, setDescription] = useState('');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  useEffect(() => {
    if (opened) {
      setTitle('');
      setType('general');
      setDescription('');
      setSiteId(session.siteId || null);
      setFile(null);
      setProgress(null);
    }
  }, [opened, session.siteId]);

  const plantChoices = (sites.data ?? []).filter((s) =>
    access.can('organization.document.upload', s.id),
  );
  const fileError = file ? checkFile(file) : null;

  const submit = async () => {
    const problem = checkFile(file);
    if (problem) return notifyError(problem);
    setProgress(0);
    try {
      await upload.mutateAsync({
        file: file!,
        onProgress: setProgress,
        metadata: {
          title: title || file!.name,
          document_type: type,
          description: description || null,
          site_id: siteId,
        },
      });
      notifySuccess('Document uploaded');
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    } finally {
      setProgress(null);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={() => !upload.isPending && onClose()}
      title="Upload document"
      centered
    >
      <Stack>
        <FileInput
          label="File"
          accept={ACCEPT}
          value={file}
          onChange={setFile}
          error={fileError}
          clearable
        />
        <TextInput
          label="Title"
          placeholder={file?.name}
          value={title}
          onChange={(e) => setTitle(e.currentTarget.value)}
        />
        <Select
          label="Type"
          data={options(DOCUMENT_TYPES)}
          value={type}
          onChange={(v) => setType((v as DocumentType) ?? 'general')}
        />
        <Select
          label="Plant"
          description={
            access.can('organization.document.upload')
              ? 'Empty = organization-wide'
              : 'Plants where you can upload'
          }
          clearable={access.can('organization.document.upload')}
          data={plantChoices.map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
          value={siteId}
          onChange={setSiteId}
        />
        <Textarea
          label="Description"
          autosize
          minRows={2}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        <UploadProgress percent={progress} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={upload.isPending}>
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            loading={upload.isPending}
            disabled={!file || Boolean(fileError)}
          >
            Upload
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function DocumentDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const document = useDocument(id);
  const access = useAccess();
  const upload = useUploadDocument();
  const action = useDocumentAction();
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const doc = document.data;
  const canUpload = doc ? access.can('organization.document.upload', doc.site_id) : false;

  const addVersion = async () => {
    const problem = checkFile(file);
    if (problem || !doc) return notifyError(problem ?? 'No document');
    setProgress(0);
    try {
      await upload.mutateAsync({ file: file!, documentId: doc.id, onProgress: setProgress });
      setFile(null);
      notifySuccess('New version uploaded');
    } catch (error) {
      notifyError(describeError(error));
    } finally {
      setProgress(null);
    }
  };

  const download = (d: Document, versionId?: string) =>
    downloadDocument(d, versionId).catch((e: unknown) => notifyError(describeError(e)));

  return (
    <Drawer
      opened={id !== null}
      onClose={onClose}
      position="right"
      size="lg"
      title={doc?.title ?? 'Document'}
    >
      <QueryState isLoading={document.isLoading} error={document.error}>
        {doc && (
          <Stack>
            <Group>
              <StatusBadge status={doc.status} />
              <Text size="sm" c="dimmed">
                {DOCUMENT_TYPES[doc.document_type]}
              </Text>
            </Group>
            {doc.description && <Text size="sm">{doc.description}</Text>}
            <Group>
              {doc.current_version && (
                <Button onClick={() => void download(doc)}>Download current</Button>
              )}
              {access.can('organization.document.archive', doc.site_id) && (
                <LifecycleActions
                  entityLabel={doc.title}
                  actions={doc.allowed_actions}
                  loading={action.isPending}
                  onRun={(name, reason) =>
                    action
                      .mutateAsync({ document: doc, action: name, reason })
                      .catch((e: unknown) => {
                        notifyError(describeError(e));
                        throw e;
                      })
                  }
                />
              )}
            </Group>
            <Title order={5}>Versions</Title>
            <Table verticalSpacing="xs">
              <Table.Tbody>
                {[...(doc.versions ?? [])].reverse().map((v) => (
                  <Table.Tr key={v.id}>
                    <Table.Td>v{v.version_no}</Table.Td>
                    <Table.Td>
                      <Text size="sm">{v.original_file_name}</Text>
                      <Text size="xs" c="dimmed">
                        {formatBytes(v.size_bytes)} · {formatDateTime(v.created_at)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {v.status === 'uploaded' ? (
                        <Button size="xs" variant="subtle" onClick={() => void download(doc, v.id)}>
                          Download
                        </Button>
                      ) : (
                        <Text size="xs" c="dimmed">
                          upload incomplete
                        </Text>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            {canUpload && doc.status !== 'archived' && (
              <Group align="flex-end">
                <FileInput
                  label="New version"
                  accept={ACCEPT}
                  value={file}
                  onChange={setFile}
                  clearable
                  style={{ flex: 1 }}
                />
                <Button
                  onClick={() => void addVersion()}
                  loading={upload.isPending}
                  disabled={!file}
                >
                  Upload
                </Button>
              </Group>
            )}
            <UploadProgress percent={progress} />
          </Stack>
        )}
      </QueryState>
    </Drawer>
  );
}

export function DocumentsPage() {
  const access = useAccess();
  const session = useSession();
  const sites = useSites();
  const [q, setQ] = useState('');
  const [type, setType] = useState<DocumentType | null>(null);
  const [archived, setArchived] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const documents = useDocuments({
    q,
    documentType: type,
    siteId: session.siteId || null,
    status: archived ? 'archived' : null,
  });
  const rows = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const plant = (id: string | null) =>
    id ? (sites.data?.find((s) => s.id === id)?.code ?? '—') : 'Organization';

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Documents</Title>
          <Text c="dimmed" size="sm">
            Drawings, procedures, certificates and other files, with version history.
          </Text>
        </div>
        {access.canAny('organization.document.upload') && (
          <Button onClick={() => setUploading(true)}>Upload</Button>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Search title or description"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
          w={280}
        />
        <Select
          placeholder="All types"
          data={options(DOCUMENT_TYPES)}
          value={type}
          onChange={(v) => setType(v as DocumentType | null)}
          clearable
        />
        <Select
          data={[
            { value: 'current', label: 'Current' },
            { value: 'archived', label: 'Archived' },
          ]}
          value={archived ? 'archived' : 'current'}
          onChange={(v) => setArchived(v === 'archived')}
          w={140}
        />
      </Group>
      <QueryState isLoading={documents.isLoading} error={documents.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No documents found.</Text>
        ) : (
          <Table.ScrollContainer minWidth={720}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Title</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Plant</Table.Th>
                  <Table.Th>Version</Table.Th>
                  <Table.Th>Updated</Table.Th>
                  <Table.Th>Status</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((d) => (
                  <Table.Tr
                    key={d.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setOpenId(d.id)}
                  >
                    <Table.Td>{d.title}</Table.Td>
                    <Table.Td>{DOCUMENT_TYPES[d.document_type]}</Table.Td>
                    <Table.Td>{plant(d.site_id)}</Table.Td>
                    <Table.Td>
                      {d.current_version ? `v${d.current_version.version_no}` : '—'}
                    </Table.Td>
                    <Table.Td>{formatDateTime(d.updated_at)}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={d.status} />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
        {documents.hasNextPage && (
          <Button
            variant="default"
            onClick={() => void documents.fetchNextPage()}
            loading={documents.isFetchingNextPage}
          >
            Load more
          </Button>
        )}
      </QueryState>
      <UploadModal opened={uploading} onClose={() => setUploading(false)} />
      <DocumentDrawer id={openId} onClose={() => setOpenId(null)} />
    </Stack>
  );
}
