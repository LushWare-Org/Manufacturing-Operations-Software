/** Small form building blocks shared by the platform screens. */
import { useRef } from 'react';
import { Avatar, Button, FileButton, Group, SimpleGrid, Text, TextInput } from '@mantine/core';
import type { FieldValues, Path, UseFormRegister } from 'react-hook-form';
import type { AddressView } from '@mom/contracts';

export const EMPTY_ADDRESS: AddressView = {
  address_line_1: null,
  address_line_2: null,
  city: null,
  state_or_province: null,
  postal_code: null,
  country_code: null,
};

/** Address inputs bound to `<prefix>.address_line_1` etc. */
export function AddressFields<T extends FieldValues>({
  register,
  prefix,
}: {
  register: UseFormRegister<T>;
  prefix: string;
}) {
  const field = (name: keyof AddressView) => register(`${prefix}.${name}` as Path<T>);
  return (
    <SimpleGrid cols={{ base: 1, sm: 2 }}>
      <TextInput label="Address line 1" {...field('address_line_1')} />
      <TextInput label="Address line 2" {...field('address_line_2')} />
      <TextInput label="City" {...field('city')} />
      <TextInput label="State / province" {...field('state_or_province')} />
      <TextInput label="Postal code" {...field('postal_code')} />
      <TextInput
        label="Country code"
        description="ISO 3166, e.g. LK"
        maxLength={2}
        {...field('country_code')}
      />
    </SimpleGrid>
  );
}

/** Empty strings → null, so cleared inputs clear the stored value. */
export function nullifyBlanks<T extends Record<string, unknown>>(values: T): T {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [
      k,
      typeof v === 'string' && v.trim() === '' ? null : v,
    ]),
  ) as T;
}

export const IMAGE_TYPES = 'image/png,image/jpeg,image/webp';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Picture + "Change" button; the parent uploads and saves the returned path. */
export function ImagePicker({
  url,
  label,
  disabled,
  loading,
  onPick,
}: {
  url: string | null;
  label: string;
  disabled?: boolean;
  loading?: boolean;
  onPick: (file: File) => void;
}) {
  const reset = useRef<() => void>(null);
  return (
    <Group>
      <Avatar src={url} size={64} radius="md" alt={label} />
      <div>
        <FileButton
          resetRef={reset}
          accept={IMAGE_TYPES}
          onChange={(file) => {
            if (file) onPick(file);
            reset.current?.();
          }}
        >
          {(props) => (
            <Button {...props} size="xs" variant="default" disabled={disabled} loading={loading}>
              Change {label.toLowerCase()}
            </Button>
          )}
        </FileButton>
        <Text size="xs" c="dimmed" mt={4}>
          PNG, JPEG or WebP, up to 5 MB
        </Text>
      </div>
    </Group>
  );
}
