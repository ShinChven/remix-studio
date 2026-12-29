import { AppData, Library, LibraryItem, LibraryType, Project, ProjectGroup, ProjectNote, ProjectNoteSource, ProjectStatus, AlbumItem, TrashItem, TrashedProject, Job } from '../../src/types';
import type { ProjectGroupUpdateInput } from './project-group-repository';
import type { AlbumItemSort } from '../../src/types';
import type { ProjectMergePlan, ProjectMergeResult, SaveAlbumItemHdrInput } from './project-repository';

export interface IRepository {
  // === Library CRUD ===
  /** The values that name a stored file outside the account. */
  foreignFiles(userId: string, values: readonly unknown[]): Promise<string[]>;

  getUserLibraries(userId: string, page?: number, limit?: number, q?: string, includeItems?: boolean, type?: LibraryType, nameOnly?: boolean, excludeAgentBlocked?: boolean): Promise<{ items: Library[], total: number, page: number, pages: number }>;
  getLibrary(userId: string, libraryId: string): Promise<Library | null>;
  getLibraryType(userId: string, libraryId: string): Promise<LibraryType | null>;
  getLibrarySummary(userId: string, libraryId: string, includeItemCount?: boolean): Promise<Omit<Library, 'items'> | null>;
  getLibraryCoverItems(userId: string, libraryIds: string[]): Promise<Map<string, LibraryItem>>;
  getLibraryItemRefs(userId: string, libraryIds: string[]): Promise<import('./library-repository').LibraryItemRefs[]>;
  getLibraryItemContents(userId: string, itemIds: string[]): Promise<Map<string, { content: string; title?: string }>>;
  createLibrary(userId: string, library: Omit<Library, 'items'>): Promise<void>;
  updateLibrary(userId: string, libraryId: string, updates: { name?: string; description?: string | null; type?: string; agentBlocked?: boolean }): Promise<void>;
  deleteLibrary(userId: string, libraryId: string): Promise<void>;
  setLibraryPinned(userId: string, libraryId: string, pinned: boolean): Promise<void>;
  countPinnedLibraries(userId: string): Promise<number>;

  // === Library Item CRUD ===
  getLibraryItems(userId: string, libraryId: string): Promise<LibraryItem[]>;
  getLibraryItemsByIds(userId: string, libraryId: string, itemIds: string[]): Promise<LibraryItem[]>;
  getLibraryItemsPaginated(userId: string, libraryId: string, page?: number, limit?: number, q?: string, tags?: string[], sortBy?: 'time' | 'name', sortOrder?: 'asc' | 'desc'): Promise<{ items: LibraryItem[], total: number, page: number, pages: number }>;
  createLibraryItem(userId: string, libraryId: string, item: LibraryItem): Promise<void>;
  createLibraryItemsBatch(userId: string, libraryId: string, items: LibraryItem[]): Promise<void>;
  updateLibraryItem(userId: string, libraryId: string, itemId: string, updates: Partial<LibraryItem>): Promise<void>;
  moveLibraryItems(userId: string, libraryId: string, destinationLibraryId: string, itemIds: string[]): Promise<number>;

  // === Library Search ===
  searchLibraryItems(userId: string, query?: string, options?: { libraryId?: string; tags?: string[]; page?: number; limit?: number; excludeAgentBlocked?: boolean }): Promise<{ items: (LibraryItem & { libraryId: string; libraryName: string; libraryDescription?: string })[]; total: number; page: number; pages: number }>;

  // === Project Group CRUD ===
  listProjectGroups(userId: string, options?: { page?: number; limit?: number; q?: string; excludeAgentBlocked?: boolean }): Promise<{ items: ProjectGroup[]; total: number; page: number; pages: number }>;
  getProjectGroup(userId: string, groupId: string): Promise<ProjectGroup | null>;
  createProjectGroup(userId: string, input: { name: string; description?: string | null; projectIds?: string[] }): Promise<ProjectGroup>;
  updateProjectGroup(userId: string, groupId: string, input: ProjectGroupUpdateInput): Promise<{ group: ProjectGroup; affectedProjectIds: string[] }>;
  deleteProjectGroup(userId: string, groupId: string): Promise<{ affectedProjects: number; affectedProjectIds: string[] }>;

  // === Project Note CRUD ===
  listProjectNotes(userId: string, projectId: string, options?: { q?: string; pinned?: boolean; sort?: 'updated' | 'created'; page?: number; limit?: number }): Promise<{ items: ProjectNote[]; total: number; page: number; pages: number }>;
  getAllProjectNotes(userId: string, projectId: string): Promise<ProjectNote[]>;
  getProjectNote(userId: string, projectId: string, noteId: string): Promise<ProjectNote | null>;
  countProjectNotes(userId: string, projectId: string): Promise<number>;
  createProjectNote(userId: string, projectId: string, input: { title?: string | null; content: string; pinned?: boolean; source: ProjectNoteSource; updatedBySource?: ProjectNoteSource; createdAt?: number; updatedAt?: number }): Promise<ProjectNote>;
  updateProjectNote(userId: string, projectId: string, noteId: string, input: { title?: string | null; content?: string; pinned?: boolean; actorSource: ProjectNoteSource }): Promise<ProjectNote>;
  appendProjectNote(userId: string, projectId: string, noteId: string, input: { content: string; separator?: string; actorSource: ProjectNoteSource }): Promise<ProjectNote>;
  deleteProjectNote(userId: string, projectId: string, noteId: string): Promise<boolean>;

  // === Project CRUD ===
  getUserProjects(userId: string, page?: number, limit?: number, q?: string, status?: ProjectStatus | 'all', nameOnly?: boolean, summary?: boolean, groupId?: string, excludeAgentBlocked?: boolean): Promise<{ items: Project[], total: number, page: number, pages: number }>;
  getProject(userId: string, projectId: string): Promise<Project | null>;
  getProjectWorkflow(userId: string, projectId: string): Promise<import('../../src/types').WorkflowItem[]>;
  getProjectWorkflowState(userId: string, projectId: string): Promise<{ items: import('../../src/types').WorkflowItem[]; workflowHash: string }>;
  getProjectJobs(userId: string, projectId: string, options?: { excludeStatus?: string[]; includeWorkflowSnapshot?: boolean }): Promise<Job[]>;
  getProjectJobsByIds(userId: string, projectId: string, jobIds: string[], options?: { includeWorkflowSnapshot?: boolean }): Promise<Job[]>;
  findProjectJobsForStart(
    userId: string,
    projectId: string,
    options: { mode: 'allDrafts' | 'selected'; jobIds?: string[] },
  ): Promise<Array<Pick<Job, 'id' | 'status'>>>;
  countPendingProjectJobs(userId: string, projectId: string): Promise<number>;
  countProjectJobsByStatus(userId: string, projectId: string): Promise<Record<Job['status'], number>>;
  createProjectJobs(userId: string, projectId: string, jobs: Job[]): Promise<number>;
  startProjectJobs(userId: string, projectId: string, jobIds: string[], batchId?: string): Promise<number>;
  getJob(userId: string, projectId: string, jobId: string): Promise<Job | null>;
  updateJob(userId: string, projectId: string, jobId: string, updates: Partial<Job>): Promise<void>;
  getProjectCompletedJobs(
    userId: string,
    projectId: string,
    options?: { page?: number; limit?: number; sort?: 'newest' | 'oldest' },
  ): Promise<{ items: import('../../src/types').Job[]; total: number; page: number; pages: number }>;
  getProjectAlbum(
    userId: string,
    projectId: string,
    options?: {
      page?: number;
      limit?: number;
      sort?: AlbumItemSort;
      aspectRatios?: string[];
      tags?: string[];
      tagMatch?: 'all' | 'any';
      q?: string;
    },
  ): Promise<{
    items: AlbumItem[];
    total: number;
    page: number;
    pages: number;
    totalSize: number;
    aspectRatioCounts: { ratio: string; count: number }[];
    tagCounts: { tag: string; count: number }[];
  }>;
  createProject(userId: string, project: Project): Promise<void>;
  updateProject(userId: string, projectId: string, updates: Partial<Project>, options?: import('./workflow-guard').SaveWorkflowOptions): Promise<{ workflowHash?: string }>;
  deleteProject(userId: string, projectId: string): Promise<void>;
  deleteProjectJob(userId: string, projectId: string, jobId: string): Promise<void>;
  deleteProjectJobs(userId: string, projectId: string, jobIds: string[]): Promise<number>;
  rewriteJobStorageKeys(userId: string, projectId: string, oldPrefix: string, newPrefix: string): Promise<void>;

  // === Album CRUD ===
  getAllProjectAlbumItems(userId: string, projectId: string): Promise<AlbumItem[]>;
  getAlbumItem(userId: string, projectId: string, itemId: string): Promise<AlbumItem | null>;
  setAlbumItemDimensions(userId: string, projectId: string, itemId: string, imageUrl: string, size: { width: number; height: number }): Promise<void>;
  addAlbumItem(userId: string, projectId: string, item: AlbumItem): Promise<void>;
  saveAlbumItemHdr(userId: string, projectId: string, albumItemId: string, hdr: SaveAlbumItemHdrInput): Promise<void>;
  updateAlbumItemFiles(
    userId: string,
    projectId: string,
    itemId: string,
    files: Partial<Pick<AlbumItem, 'imageUrl' | 'thumbnailUrl' | 'optimizedUrl'>>,
    options?: { ifImageUrl?: string },
  ): Promise<boolean>;
  deleteAlbumItem(userId: string, projectId: string, itemId: string): Promise<AlbumItem | null>;
  getHdrGainMapKeys(userId: string, scope: { projectId: string; albumItemIds?: string[] }): Promise<string[]>;
  markAlbumItemRawPurged(
    userId: string,
    projectId: string,
    itemId: string,
    file: { imageUrl: string; size: number; ifImageUrl: string },
  ): Promise<string[] | null>; // null: no row matched; else files nothing names any more
  hasActiveProjectExport(userId: string, projectId: string): Promise<boolean>;
  getLatestProjectBundle(userId: string, projectId: string): Promise<{ createdAt: number; savedToDrive: boolean } | null>;
  getUnsettledJobMediaText(userId: string): Promise<string[]>;
  rewriteMediaReferences(userId: string, marker: string, replace: (value: string) => string | undefined): Promise<number>;
  moveAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ): Promise<{ movedItems: number; movedJobs: number }>;
  copyAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ): Promise<{ copiedItems: number; copiedJobs: number }>;
  mergeProjectInto(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { plan: ProjectMergePlan; keyMap: Record<string, string>; bucket?: string; destinationName: string },
  ): Promise<ProjectMergeResult>;
  getAlbumTagCounts(userId: string, projectId: string): Promise<{ tag: string; count: number }[]>;
  setAlbumItemTags(userId: string, projectId: string, itemId: string, tags: string[]): Promise<AlbumItem | null>;
  updateAlbumItemsTags(
    userId: string,
    projectId: string,
    options: {
      itemIds?: string[];
      all?: boolean;
      add?: string[];
      remove?: string[];
      replace?: string[];
      aspectRatios?: string[];
      tags?: string[];
      tagMatch?: 'all' | 'any';
      q?: string;
    },
  ): Promise<{ updated: number }>;

  // === Export CRUD ===
  getExportTasks(userId: string, projectId: string): Promise<any[]>;
  getAllExportTasks(userId: string, page?: number, limit?: number): Promise<{ items: any[]; total: number; page: number; pages: number }>;
  getCompletedExportTasksMissingSize(userId: string): Promise<Array<{ id: string; s3Key?: string }>>;
  getExportTask(userId: string, taskId: string): Promise<any | undefined>;
  saveExportTask(userId: string, taskId: string, data: any): Promise<void>;
  updateExportTask(userId: string, taskId: string, data: any): Promise<boolean>;
  listExportTaskKeys(userId?: string): Promise<Array<{ id: string; userId: string; status: string; s3Key?: string }>>;
  deleteExportTask(userId: string, taskId: string): Promise<void>;
  // Queue operations
  claimNextExportTask(workerId: string): Promise<any | null>;
  heartbeatExportTask(taskId: string): Promise<boolean>;
  reapStaleExportTasks(thresholdMinutes?: number): Promise<number>;

  // === Project import CRUD + Queue ===
  getProjectImportTasks(userId: string, page?: number, limit?: number): Promise<{ items: any[]; total: number; page: number; pages: number }>;
  getProjectImportTask(userId: string, taskId: string): Promise<any | undefined>;
  listProjectImportTaskKeys(userId?: string): Promise<Array<{ id: string; userId: string; status: string }>>;
  saveProjectImportTask(userId: string, taskId: string, data: any): Promise<void>;
  deleteProjectImportTask(userId: string, taskId: string): Promise<void>;
  claimNextProjectImportTask(workerId: string): Promise<any | null>;
  heartbeatProjectImportTask(taskId: string): Promise<void>;
  reapStaleProjectImportTasks(thresholdMinutes?: number): Promise<number>;

  // === Delivery Task CRUD + Queue ===
  saveDeliveryTask(userId: string, taskId: string, data: any): Promise<void>;
  getDeliveryTask(userId: string, taskId: string): Promise<any | undefined>;
  listActiveDeliveryTasks(userId: string): Promise<any[]>;
  deleteDeliveryTask(userId: string, taskId: string): Promise<void>;
  claimNextDeliveryTask(workerId: string): Promise<any | null>;
  heartbeatDeliveryTask(taskId: string): Promise<void>;
  reapStaleDeliveryTasks(thresholdMinutes?: number): Promise<number>;



  // === Trash CRUD ===
  getTrashItems(userId: string): Promise<TrashItem[]>;
  moveToTrash(userId: string, projectId: string, itemId: string): Promise<void>;
  restoreTrashItem(userId: string, itemId: string): Promise<{ hdrQueued: boolean }>;
  deleteTrashPermanently(userId: string, itemId: string): Promise<string[]>; // Returns S3 keys (original, thumb, opt)
  emptyTrash(userId: string): Promise<string[]>; // Returns S3 keys

  // === Projects in the recycle bin ===
  moveProjectToTrash(userId: string, projectId: string): Promise<boolean>;
  getTrashedProjects(userId: string): Promise<TrashedProject[]>;
  getTrashedProjectIds(userId: string, projectIds?: string[]): Promise<string[]>;
  restoreTrashedProjects(userId: string, projectIds: string[]): Promise<string[]>;
  deleteProjectTrashItems(userId: string, projectId: string): Promise<string[]>; // Returns S3 keys

  // === Library Trash ===
  moveLibraryItemsToTrash(userId: string, libraryId: string, itemIds: string[]): Promise<number>;
  getLibraryTrashItems(userId: string): Promise<TrashItem[]>;
  restoreLibraryTrashItems(userId: string, itemIds: string[]): Promise<{ restored: number; libraryIds: string[] }>;
  /** Omit itemIds to empty the bin. Returns the S3 keys that are safe to delete. */
  deleteLibraryTrashPermanently(userId: string, itemIds?: string[]): Promise<string[]>;

  // === Legacy (for migration/import) ===
  getUserData(userId: string): Promise<AppData>;
  saveAllData(data: AppData): Promise<void>;
  autoImportJson(dataDir: string): Promise<void>;

  /**
   * Fetches all items in a user's partition for storage analysis.
   * This is more efficient than fetching projects, libraries, and trash separately.
   */
  getAllUserItems(userId: string): Promise<any[]>;

  /** Per-category storage usage computed via SQL aggregates. */
  getStorageUsageAggregate(userId: string): Promise<{
    projects: number;
    campaigns: number;
    libraries: number;
    archives: number;
    trash: number;
    /** Staged MCP uploads not yet expired, including ones still arriving. */
    staging: number;
  }>;

  /** Bytes of Ultra HDR gain maps per project, in the album and in the trash. */
  getHdrGainMapBytes(
    userId: string,
    projectIds?: string[],
  ): Promise<{ album: Map<string, number>; trash: Map<string, number> }>;

  /** Bytes each project holds: album, trash, exports and their HDR gain maps. */
  getProjectSizes(userId: string, projectIds: string[]): Promise<Record<string, number>>;

  /** Per-project album stats (count + size) aggregated in SQL. */
  getAlbumStatsByProject(
    userId: string,
    projectIds: string[],
  ): Promise<Record<string, { itemCount: number; totalSize: number }>>;
}
