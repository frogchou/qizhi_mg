type PlatformRole = 'test' | 'production';

export function platformRoles(): readonly PlatformRole[] {
  switch (process.env.MG_ASSEMBLY_PLATFORM_ROLE) {
    case 'unified': return ['test','production'];
    case 'test': return ['test'];
    case 'production': return ['production'];
    default: return [];
  }
}
