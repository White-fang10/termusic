import type { SearchResult } from '../core/types.js';
import type { MusicProvider } from './music-provider.js';
import type { ProviderDescriptor } from './provider-capabilities.js';

export interface RegisteredProvider {
  readonly provider: MusicProvider;
  readonly descriptor: ProviderDescriptor;
}

export class ProviderRegistry {
  private readonly providers = new Map<string, RegisteredProvider>();
  private selectedProviderId: string | undefined;

  register(provider: MusicProvider, descriptor: ProviderDescriptor): void {
    if (provider.id !== descriptor.id) throw new Error('Provider and descriptor IDs must match.');
    if (this.providers.has(provider.id)) throw new Error(`Provider "${provider.id}" is already registered.`);
    this.providers.set(provider.id, { provider, descriptor });
    this.selectedProviderId ??= provider.id;
  }

  list(): readonly ProviderDescriptor[] { return [...this.providers.values()].map(({ descriptor }) => descriptor); }
  get(id: string): RegisteredProvider | undefined { return this.providers.get(id); }
  getSelected(): RegisteredProvider | undefined {
    return this.selectedProviderId ? this.providers.get(this.selectedProviderId) : undefined;
  }
  select(id: string): void {
    if (!this.providers.has(id)) throw new Error(`Unknown provider "${id}". Use /providers to list providers.`);
    this.selectedProviderId = id;
  }
  async search(query: string, providerId = this.selectedProviderId): Promise<readonly SearchResult[]> {
    const registered = providerId ? this.providers.get(providerId) : undefined;
    if (!registered) throw new Error('No search provider is selected. Use /provider <id>.');
    if (!registered.descriptor.connected) throw new Error(`${registered.descriptor.name} is not configured. See /help for setup.`);
    if (!registered.descriptor.capabilities.search) throw new Error(`${registered.descriptor.name} does not support search.`);
    return registered.provider.search(query);
  }
}
