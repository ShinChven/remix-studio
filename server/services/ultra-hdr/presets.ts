import type { PrismaClient, UltraHdrPreset } from '@prisma/client';
import type { LiveEventPublisher } from '../../live/user-live-hub';
import { isBuiltInUltraHdrPreset } from '../../../src/lib/ultra-hdr-params';
import {
  ULTRA_HDR_CUSTOM_PRESET_LIMIT,
  ULTRA_HDR_PRESET_IDS,
  ULTRA_HDR_PRESET_NAME_MAX,
  ULTRA_HDR_PRESETS,
  normalizeUltraHdrLook,
  type UltraHdrCustomPreset,
  type UltraHdrLook,
} from './constants';

export class UltraHdrPresetError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

export interface UltraHdrPresetInput extends Partial<UltraHdrLook> {
  name?: string;
}

function toCustomPreset(row: UltraHdrPreset): UltraHdrCustomPreset {
  return {
    id: row.id,
    name: row.name,
    stops: row.stops,
    knee: row.knee,
    curve: row.curve,
    sat: row.sat,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** The user's preset with this id; a built-in id gets its own answer, since those cannot change. */
async function ownPreset(prisma: PrismaClient, userId: string, id: string): Promise<UltraHdrPreset> {
  if (isBuiltInUltraHdrPreset(id)) {
    throw new UltraHdrPresetError('Built-in presets cannot be changed. Create a preset of your own from it instead.', 400);
  }
  const row = await prisma.ultraHdrPreset.findFirst({ where: { id, userId } });
  if (!row) throw new UltraHdrPresetError('Preset not found', 404);
  return row;
}

function cleanName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new UltraHdrPresetError('A preset needs a name', 400);
  if (name.length > ULTRA_HDR_PRESET_NAME_MAX) {
    throw new UltraHdrPresetError(`A preset name can be at most ${ULTRA_HDR_PRESET_NAME_MAX} characters`, 400);
  }
  return name;
}

/** The built-in presets, as the API and tools list them. */
export function builtInUltraHdrPresets() {
  return ULTRA_HDR_PRESET_IDS.map((id) => ({ id, ...ULTRA_HDR_PRESETS[id] }));
}

/** Create, edit and delete the presets a user saved. Every call is scoped to one user. */
export class UltraHdrPresetService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly liveEvents?: LiveEventPublisher,
  ) {}

  async list(userId: string): Promise<UltraHdrCustomPreset[]> {
    const rows = await this.prisma.ultraHdrPreset.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toCustomPreset);
  }

  async create(userId: string, input: UltraHdrPresetInput): Promise<UltraHdrCustomPreset> {
    const name = cleanName(input.name);
    const count = await this.prisma.ultraHdrPreset.count({ where: { userId } });
    if (count >= ULTRA_HDR_CUSTOM_PRESET_LIMIT) {
      throw new UltraHdrPresetError(`You can keep at most ${ULTRA_HDR_CUSTOM_PRESET_LIMIT} presets`, 409);
    }
    const look = normalizeUltraHdrLook(input);
    const row = await this.prisma.ultraHdrPreset.create({ data: { userId, name, ...look } });
    this.liveEvents?.publishChange(userId, { resource: 'hdr_preset', action: 'created', id: row.id });
    return toCustomPreset(row);
  }

  /** Renames a preset and/or changes its look. Values left out stay as they are. */
  async update(userId: string, id: string, input: UltraHdrPresetInput): Promise<UltraHdrCustomPreset> {
    const existing = await ownPreset(this.prisma, userId, id);
    const name = input.name !== undefined ? cleanName(input.name) : existing.name;
    const look = normalizeUltraHdrLook(input, existing);
    const row = await this.prisma.ultraHdrPreset.update({ where: { id: existing.id }, data: { name, ...look } });
    this.liveEvents?.publishChange(userId, { resource: 'hdr_preset', action: 'updated', id: row.id });
    return toCustomPreset(row);
  }

  /**
   * Deletes a preset. Images and project defaults that used it keep their values: a preset only
   * fills in values when chosen, so nothing has to be regenerated.
   */
  async delete(userId: string, id: string): Promise<UltraHdrCustomPreset> {
    const existing = await ownPreset(this.prisma, userId, id);
    await this.prisma.ultraHdrPreset.delete({ where: { id: existing.id } });
    this.liveEvents?.publishChange(userId, { resource: 'hdr_preset', action: 'deleted', id: existing.id });
    return toCustomPreset(existing);
  }
}
