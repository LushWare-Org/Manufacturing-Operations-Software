/** Server state (TanStack Query). Keys are per tenant so switching tenants never mixes data. */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  Item,
  Site,
  page,
  type CreateItemBody,
  type CreateSiteBody,
  type ItemAction,
  type ItemStatus,
  type ItemType,
  type SiteAction,
  type UpdateItemBody,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const ItemPage = page(Item);

export function useSites() {
  const { organizationId: tenantId } = useSession();
  return useQuery({
    queryKey: ['sites', tenantId],
    queryFn: () => api('/api/v1/sites', { schema: z.array(Site) }),
    enabled: Boolean(tenantId),
  });
}

export function useCreateSite() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSiteBody) =>
      api('/api/v1/sites', { method: 'POST', body, schema: Site, command: true }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['sites'] }),
  });
}

export function useSiteAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { site: Site; action: SiteAction; reason?: string }) =>
      api(`/api/v1/sites/${input.site.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Site,
        command: true,
        version: input.site.version,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['sites'] }),
  });
}

export interface ItemFilters {
  q?: string;
  itemType?: ItemType | null;
  status?: ItemStatus | null;
}

export function useItems(filters: ItemFilters) {
  const { organizationId: tenantId } = useSession();
  return useInfiniteQuery({
    queryKey: ['items', tenantId, filters],
    enabled: Boolean(tenantId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (filters.q?.trim()) params.set('q', filters.q.trim());
      if (filters.itemType) params.set('item_type', filters.itemType);
      if (filters.status) params.set('status', filters.status);
      if (pageParam) params.set('cursor', pageParam);
      return api(`/api/v1/items?${params}`, { schema: ItemPage });
    },
    getNextPageParam: (last) => last.next_cursor,
  });
}

export function useItem(id: string) {
  const { organizationId: tenantId } = useSession();
  return useQuery({
    queryKey: ['item', tenantId, id],
    queryFn: () => api(`/api/v1/items/${id}`, { schema: Item }),
    enabled: Boolean(tenantId),
  });
}

function useItemMutation<V>(fn: (variables: V) => Promise<Item>) {
  const client = useQueryClient();
  const { organizationId: tenantId } = useSession();
  return useMutation({
    mutationFn: fn,
    onSuccess: (item) => {
      client.setQueryData(['item', tenantId, item.id], item);
      void client.invalidateQueries({ queryKey: ['items'] });
    },
  });
}

export function useCreateItem() {
  return useItemMutation((body: CreateItemBody) =>
    api('/api/v1/items', { method: 'POST', body, schema: Item, command: true }),
  );
}

export function useUpdateItem() {
  return useItemMutation((input: { item: Item; changes: UpdateItemBody }) =>
    api(`/api/v1/items/${input.item.id}`, {
      method: 'PATCH',
      body: input.changes,
      schema: Item,
      command: true,
      version: input.item.version,
    }),
  );
}

export function useItemAction() {
  return useItemMutation((input: { item: Item; action: ItemAction; reason?: string }) =>
    api(`/api/v1/items/${input.item.id}/${input.action}`, {
      method: 'POST',
      body: { reason: input.reason || null },
      schema: Item,
      command: true,
      version: input.item.version,
    }),
  );
}
