/** Organization profile and settings (owner/admin: organization.org.update). */
import { useEffect } from 'react';
import {
  Button,
  Divider,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { Controller, useForm } from 'react-hook-form';
import {
  COMPANY_SIZES,
  INDUSTRIES,
  type AddressView,
  type CompanySize,
  type Industry,
  type Organization,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useImageUpload, useOrganization, useUpdateOrganization } from '../api/platform';
import {
  AddressFields,
  EMPTY_ADDRESS,
  ImagePicker,
  MAX_IMAGE_BYTES,
  nullifyBlanks,
} from '../components/FormParts';
import { QueryState } from '../components/QueryState';
import { applyServerErrors, notifyError, notifySuccess } from '../lib/forms';
import { options } from '../lib/labels';

interface OrgValues {
  name: string;
  legal_name: string | null;
  industry: Industry | null;
  company_size: CompanySize | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  tax_registration_number: string | null;
  time_zone: string;
  default_currency: string;
  address: AddressView;
}

const FIELDS = [
  'name',
  'legal_name',
  'industry',
  'company_size',
  'email',
  'phone',
  'website',
  'tax_registration_number',
  'time_zone',
  'default_currency',
] as const;

const valuesOf = (org: Organization): OrgValues => ({
  name: org.name,
  legal_name: org.legal_name,
  industry: org.industry,
  company_size: org.company_size,
  email: org.email,
  phone: org.phone,
  website: org.website,
  tax_registration_number: org.tax_registration_number,
  time_zone: org.time_zone,
  default_currency: org.default_currency,
  address: org.address ?? EMPTY_ADDRESS,
});

function OrganizationForm({
  organization,
  canEdit,
}: {
  organization: Organization;
  canEdit: boolean;
}) {
  const update = useUpdateOrganization();
  const upload = useImageUpload('logo');
  const form = useForm<OrgValues>({ defaultValues: valuesOf(organization) });
  useEffect(() => form.reset(valuesOf(organization)), [organization, form]);

  const submit = form.handleSubmit(async (values) => {
    try {
      await update.mutateAsync({
        organization,
        changes: {
          ...nullifyBlanks({ ...values, address: undefined }),
          name: values.name.trim(),
          time_zone: values.time_zone,
          default_currency: values.default_currency.toUpperCase(),
          address: nullifyBlanks(values.address),
        },
      });
      notifySuccess('Organization saved');
    } catch (error) {
      applyServerErrors(error, form.setError, FIELDS);
    }
  });

  const changeLogo = async (file: File) => {
    if (file.size > MAX_IMAGE_BYTES) return notifyError('The image is larger than 5 MB');
    try {
      const path = await upload.mutateAsync(file);
      await update.mutateAsync({ organization, changes: { logo_path: path } });
      notifySuccess('Logo updated');
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  const errors = form.formState.errors;
  return (
    <Stack component="form" onSubmit={submit} maw={820}>
      <ImagePicker
        url={organization.logo_url}
        label="Logo"
        disabled={!canEdit}
        loading={upload.isPending}
        onPick={(f) => void changeLogo(f)}
      />
      <fieldset disabled={!canEdit} style={{ border: 0, padding: 0, margin: 0 }}>
        <Stack>
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <TextInput
              label="Name"
              required
              {...form.register('name')}
              error={errors.name?.message}
            />
            <TextInput
              label="Legal name"
              {...form.register('legal_name')}
              error={errors.legal_name?.message}
            />
            <Controller
              control={form.control}
              name="industry"
              render={({ field }) => (
                <Select
                  label="Industry"
                  data={options(INDUSTRIES)}
                  clearable
                  value={field.value}
                  onChange={field.onChange}
                />
              )}
            />
            <Controller
              control={form.control}
              name="company_size"
              render={({ field }) => (
                <Select
                  label="Company size"
                  data={[...COMPANY_SIZES]}
                  clearable
                  value={field.value}
                  onChange={(v) => field.onChange(v as CompanySize | null)}
                />
              )}
            />
            <TextInput label="Email" {...form.register('email')} error={errors.email?.message} />
            <TextInput label="Phone" {...form.register('phone')} error={errors.phone?.message} />
            <TextInput
              label="Website"
              placeholder="https://"
              {...form.register('website')}
              error={errors.website?.message}
            />
            <TextInput
              label="Tax / registration number"
              {...form.register('tax_registration_number')}
              error={errors.tax_registration_number?.message}
            />
            <Controller
              control={form.control}
              name="time_zone"
              render={({ field }) => (
                <Select
                  label="Default time zone"
                  data={Intl.supportedValuesOf('timeZone')}
                  searchable
                  value={field.value}
                  onChange={(v) => field.onChange(v ?? '')}
                  error={errors.time_zone?.message}
                />
              )}
            />
            <TextInput
              label="Default currency"
              maxLength={3}
              {...form.register('default_currency')}
              error={errors.default_currency?.message}
            />
          </SimpleGrid>
          <Divider label="Address" labelPosition="left" />
          <AddressFields register={form.register} prefix="address" />
          {canEdit && (
            <Group justify="flex-end">
              <Button type="submit" loading={update.isPending} disabled={!form.formState.isDirty}>
                Save changes
              </Button>
            </Group>
          )}
        </Stack>
      </fieldset>
    </Stack>
  );
}

export function OrganizationPage() {
  const organization = useOrganization();
  const access = useAccess();
  return (
    <Stack>
      <div>
        <Title order={2}>Organization</Title>
        <Text c="dimmed" size="sm">
          {organization.data ? `${organization.data.code} · ` : ''}Company profile used across all
          plants.
        </Text>
      </div>
      <QueryState isLoading={organization.isLoading} error={organization.error}>
        {organization.data && (
          <OrganizationForm
            organization={organization.data}
            canEdit={access.can('organization.org.update')}
          />
        )}
      </QueryState>
    </Stack>
  );
}
