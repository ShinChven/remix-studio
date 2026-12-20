import { describe, expect, test } from 'vitest';
import { createProjectGroupTools } from '../../../server/mcp/project-group-tools';
import { summarizeToolEffect } from '../../../server/mcp/tool-confirmation';

describe('MCP project group tools', () => {
  test('marks delete_project_group destructive and explains projects are kept', () => {
    const groupTools = createProjectGroupTools({ repository: {} } as any);
    expect(groupTools.find((t) => t.name === 'delete_project_group')?.requiresConfirmation).toBe(true);
    expect(
      summarizeToolEffect(
        { name: 'delete_project_group', title: 'Delete Project Group', category: 'destructive' },
        { groupId: 'g1' },
      ),
    ).toMatch(/NOT be deleted/);
  });
});
