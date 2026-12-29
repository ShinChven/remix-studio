import type { SaveWorkflowOptions } from './workflow-guard';
import { PrismaClient } from '@prisma/client';
import { AppData, Library, LibraryItem, LibraryType, Project, ProjectStatus, AlbumItem, TrashItem, Job } from '../../src/types';
import type { AlbumItemSort } from '../../src/types';
import { IRepository } from './repository';
import { LibraryRepository } from './library-repository';
import { ProjectRepository, type ProjectMergePlan, type SaveAlbumItemHdrInput } from './project-repository';
import { ProjectGroupRepository, type ProjectGroupUpdateInput } from './project-group-repository';
import { ProjectNoteRepository } from './project-note-repository';
import type { ProjectNoteSource } from '../../src/types';
import { DataRepository } from './data-repository';
import type { StorageOwnership } from '../utils/storage-ownership';

/**
 * Prisma-based facade that composes domain repositories into a single IRepository.
 */
export class PrismaRepository implements IRepository {
  private libraries: LibraryRepository;
  private projects: ProjectRepository;
  private projectGroups: ProjectGroupRepository;
  private projectNotes: ProjectNoteRepository;
  private data: DataRepository;

  constructor(client: PrismaClient, private ownership: StorageOwnership) {
    this.libraries = new LibraryRepository(client, ownership);
    this.projects = new ProjectRepository(client, ownership);
    this.projectGroups = new ProjectGroupRepository(client, this.projects);
    this.projectNotes = new ProjectNoteRepository(client);
    this.data = new DataRepository(client);
  }

  foreignFiles(userId: string, values: readonly unknown[]) { return this.ownership.foreign(userId, values); }

  // === Library CRUD ===
  getUserLibraries(userId: string, page?: number, limit?: number, q?: string, includeItems?: boolean, type?: LibraryType, nameOnly?: boolean, excludeAgentBlocked?: boolean) { return this.libraries.getUserLibraries(userId, page, limit, q, includeItems, type, nameOnly, excludeAgentBlocked); }
  getLibrary(userId: string, libraryId: string) { return this.libraries.getLibrary(userId, libraryId); }
  getLibraryType(userId: string, libraryId: string) { return this.libraries.getLibraryType(userId, libraryId); }
  getLibrarySummary(userId: string, libraryId: string, includeItemCount?: boolean) { return this.libraries.getLibrarySummary(userId, libraryId, includeItemCount); }
  getLibraryCoverItems(userId: string, libraryIds: string[]) { return this.libraries.getLibraryCoverItems(userId, libraryIds); }
  getLibraryItemRefs(userId: string, libraryIds: string[]) { return this.libraries.getLibraryItemRefs(userId, libraryIds); }
  getLibraryItemContents(userId: string, itemIds: string[]) { return this.libraries.getLibraryItemContents(userId, itemIds); }
  createLibrary(userId: string, library: Omit<Library, 'items'>) { return this.libraries.createLibrary(userId, library); }
  updateLibrary(userId: string, libraryId: string, updates: { name?: string; description?: string | null; type?: string }) { return this.libraries.updateLibrary(userId, libraryId, updates); }
  deleteLibrary(userId: string, libraryId: string) { return this.libraries.deleteLibrary(userId, libraryId); }
  setLibraryPinned(userId: string, libraryId: string, pinned: boolean) { return this.libraries.setLibraryPinned(userId, libraryId, pinned); }
  countPinnedLibraries(userId: string) { return this.libraries.countPinnedLibraries(userId); }

  // === Library Search ===
  searchLibraryItems(userId: string, query?: string, options?: { libraryId?: string; tags?: string[]; page?: number; limit?: number; excludeAgentBlocked?: boolean }) { return this.libraries.searchLibraryItems(userId, query, options); }

  // === Library Item CRUD ===
  getLibraryItems(userId: string, libraryId: string) { return this.libraries.getLibraryItems(userId, libraryId); }
  getLibraryItemsPaginated(userId: string, libraryId: string, page?: number, limit?: number, q?: string, tags?: string[], sortBy?: 'time' | 'name', sortOrder?: 'asc' | 'desc') { return this.libraries.getLibraryItemsPaginated(userId, libraryId, page, limit, q, tags, sortBy, sortOrder); }
  getLibraryItemsByIds(userId: string, libraryId: string, itemIds: string[]) { return this.libraries.getLibraryItemsByIds(userId, libraryId, itemIds); }
  createLibraryItem(userId: string, libraryId: string, item: LibraryItem) { return this.libraries.createLibraryItem(userId, libraryId, item); }
  createLibraryItemsBatch(userId: string, libraryId: string, items: LibraryItem[]) { return this.libraries.createLibraryItemsBatch(userId, libraryId, items); }
  updateLibraryItem(userId: string, libraryId: string, itemId: string, updates: Partial<LibraryItem>) { return this.libraries.updateLibraryItem(userId, libraryId, itemId, updates); }
  moveLibraryItems(userId: string, libraryId: string, destinationLibraryId: string, itemIds: string[]) { return this.libraries.moveLibraryItems(userId, libraryId, destinationLibraryId, itemIds); }

  // === Project Group CRUD ===
  listProjectGroups(userId: string, options?: { page?: number; limit?: number; q?: string; excludeAgentBlocked?: boolean }) {
    return this.projectGroups.listProjectGroups(userId, options);
  }
  getProjectGroup(userId: string, groupId: string) {
    return this.projectGroups.getProjectGroup(userId, groupId);
  }
  createProjectGroup(userId: string, input: { name: string; description?: string | null; projectIds?: string[] }) {
    return this.projectGroups.createProjectGroup(userId, input);
  }
  updateProjectGroup(userId: string, groupId: string, input: ProjectGroupUpdateInput) {
    return this.projectGroups.updateProjectGroup(userId, groupId, input);
  }
  deleteProjectGroup(userId: string, groupId: string) {
    return this.projectGroups.deleteProjectGroup(userId, groupId);
  }

  // === Project Note CRUD ===
  listProjectNotes(userId: string, projectId: string, options?: { q?: string; pinned?: boolean; sort?: 'updated' | 'created'; page?: number; limit?: number }) {
    return this.projectNotes.listProjectNotes(userId, projectId, options);
  }
  getAllProjectNotes(userId: string, projectId: string) {
    return this.projectNotes.getAllProjectNotes(userId, projectId);
  }
  getProjectNote(userId: string, projectId: string, noteId: string) {
    return this.projectNotes.getProjectNote(userId, projectId, noteId);
  }
  countProjectNotes(userId: string, projectId: string) {
    return this.projectNotes.countProjectNotes(userId, projectId);
  }
  createProjectNote(userId: string, projectId: string, input: { title?: string | null; content: string; pinned?: boolean; source: ProjectNoteSource; updatedBySource?: ProjectNoteSource; createdAt?: number; updatedAt?: number }) {
    return this.projectNotes.createProjectNote(userId, projectId, input);
  }
  updateProjectNote(userId: string, projectId: string, noteId: string, input: { title?: string | null; content?: string; pinned?: boolean; actorSource: ProjectNoteSource }) {
    return this.projectNotes.updateProjectNote(userId, projectId, noteId, input);
  }
  appendProjectNote(userId: string, projectId: string, noteId: string, input: { content: string; separator?: string; actorSource: ProjectNoteSource }) {
    return this.projectNotes.appendProjectNote(userId, projectId, noteId, input);
  }
  deleteProjectNote(userId: string, projectId: string, noteId: string) {
    return this.projectNotes.deleteProjectNote(userId, projectId, noteId);
  }

  // === Project CRUD ===
  getUserProjects(userId: string, page?: number, limit?: number, q?: string, status?: ProjectStatus | 'all', nameOnly?: boolean, summary?: boolean, groupId?: string, excludeAgentBlocked?: boolean) {
    return this.projects.getUserProjects(userId, page, limit, q, status, nameOnly, summary, groupId, excludeAgentBlocked);
  }
  getProject(userId: string, projectId: string) { return this.projects.getProject(userId, projectId); }
  getProjectWorkflow(userId: string, projectId: string) { return this.projects.getProjectWorkflow(userId, projectId); }
  getProjectWorkflowState(userId: string, projectId: string) { return this.projects.getProjectWorkflowState(userId, projectId); }
  getProjectJobs(userId: string, projectId: string, options?: { excludeStatus?: string[]; includeWorkflowSnapshot?: boolean }) {
    return this.projects.getProjectJobs(userId, projectId, options);
  }
  getProjectJobsByIds(userId: string, projectId: string, jobIds: string[], options?: { includeWorkflowSnapshot?: boolean }) {
    return this.projects.getProjectJobsByIds(userId, projectId, jobIds, options);
  }
  findProjectJobsForStart(userId: string, projectId: string, options: { mode: 'allDrafts' | 'selected'; jobIds?: string[] }) {
    return this.projects.findProjectJobsForStart(userId, projectId, options);
  }
  countPendingProjectJobs(userId: string, projectId: string) {
    return this.projects.countPendingProjectJobs(userId, projectId);
  }
  countProjectJobsByStatus(userId: string, projectId: string) {
    return this.projects.countProjectJobsByStatus(userId, projectId);
  }
  createProjectJobs(userId: string, projectId: string, jobs: Job[]) {
    return this.projects.createProjectJobs(userId, projectId, jobs);
  }
  startProjectJobs(userId: string, projectId: string, jobIds: string[], batchId?: string) {
    return this.projects.startProjectJobs(userId, projectId, jobIds, batchId);
  }
  getJob(userId: string, projectId: string, jobId: string) { return this.projects.getJob(userId, projectId, jobId); }
  updateJob(userId: string, projectId: string, jobId: string, updates: Partial<Job>) { return this.projects.updateJob(userId, projectId, jobId, updates); }
  getProjectCompletedJobs(
    userId: string,
    projectId: string,
    options?: { page?: number; limit?: number; sort?: 'newest' | 'oldest' },
  ) {
    return this.projects.getProjectCompletedJobs(userId, projectId, options);
  }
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
  ) {
    return this.projects.getProjectAlbum(userId, projectId, options);
  }
  createProject(userId: string, project: Project) { return this.projects.createProject(userId, project); }
  updateProject(userId: string, projectId: string, updates: Partial<Project>, options?: SaveWorkflowOptions) { return this.projects.updateProject(userId, projectId, updates, options); }
  deleteProject(userId: string, projectId: string) { return this.projects.deleteProject(userId, projectId); }
  deleteProjectJob(userId: string, projectId: string, jobId: string) { return this.projects.deleteProjectJob(userId, projectId, jobId); }
  deleteProjectJobs(userId: string, projectId: string, jobIds: string[]) { return this.projects.deleteProjectJobs(userId, projectId, jobIds); }
  rewriteJobStorageKeys(userId: string, projectId: string, oldPrefix: string, newPrefix: string) {
    return this.projects.rewriteJobStorageKeys(userId, projectId, oldPrefix, newPrefix);
  }

  // === Album CRUD ===
  getAllProjectAlbumItems(userId: string, projectId: string) { return this.projects.getAllProjectAlbumItems(userId, projectId); }
  getAlbumItem(userId: string, projectId: string, itemId: string) { return this.projects.getAlbumItem(userId, projectId, itemId); }
  setAlbumItemDimensions(userId: string, projectId: string, itemId: string, imageUrl: string, size: { width: number; height: number }) {
    return this.projects.setAlbumItemDimensions(userId, projectId, itemId, imageUrl, size);
  }
  addAlbumItem(userId: string, projectId: string, item: AlbumItem) { return this.projects.addAlbumItem(userId, projectId, item); }
  saveAlbumItemHdr(userId: string, projectId: string, albumItemId: string, hdr: SaveAlbumItemHdrInput) {
    return this.projects.saveAlbumItemHdr(userId, projectId, albumItemId, hdr);
  }
  updateAlbumItemFiles(
    userId: string,
    projectId: string,
    itemId: string,
    files: Partial<Pick<AlbumItem, 'imageUrl' | 'thumbnailUrl' | 'optimizedUrl'>>,
    options?: { ifImageUrl?: string },
  ) {
    return this.projects.updateAlbumItemFiles(userId, projectId, itemId, files, options);
  }
  deleteAlbumItem(userId: string, projectId: string, itemId: string) { return this.projects.deleteAlbumItem(userId, projectId, itemId); }
  getHdrGainMapKeys(userId: string, scope: { projectId: string; albumItemIds?: string[] }) { return this.projects.getHdrGainMapKeys(userId, scope); }
  markAlbumItemRawPurged(userId: string, projectId: string, itemId: string, file: { imageUrl: string; size: number; ifImageUrl: string }) {
    return this.projects.markAlbumItemRawPurged(userId, projectId, itemId, file);
  }
  hasActiveProjectExport(userId: string, projectId: string) { return this.projects.hasActiveProjectExport(userId, projectId); }
  getLatestProjectBundle(userId: string, projectId: string) { return this.projects.getLatestProjectBundle(userId, projectId); }
  getUnsettledJobMediaText(userId: string) { return this.projects.getUnsettledJobMediaText(userId); }
  rewriteMediaReferences(userId: string, marker: string, replace: (value: string) => string | undefined) {
    return this.projects.rewriteMediaReferences(userId, marker, replace);
  }
  moveAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ) {
    return this.projects.moveAlbumItemsToProject(userId, sourceProjectId, destinationProjectId, options);
  }
  copyAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ) {
    return this.projects.copyAlbumItemsToProject(userId, sourceProjectId, destinationProjectId, options);
  }
  mergeProjectInto(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { plan: ProjectMergePlan; keyMap: Record<string, string>; bucket?: string; destinationName: string },
  ) {
    return this.projects.mergeProjectInto(userId, sourceProjectId, destinationProjectId, options);
  }
  getAlbumTagCounts(userId: string, projectId: string) { return this.projects.getAlbumTagCounts(userId, projectId); }
  setAlbumItemTags(userId: string, projectId: string, itemId: string, tags: string[]) { return this.projects.setAlbumItemTags(userId, projectId, itemId, tags); }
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
  ) {
    return this.projects.updateAlbumItemsTags(userId, projectId, options);
  }

  // === Trash CRUD ===
  getTrashItems(userId: string) { return this.projects.getTrashItems(userId); }
  moveToTrash(userId: string, projectId: string, itemId: string) { return this.projects.moveToTrash(userId, projectId, itemId); }
  restoreTrashItem(userId: string, itemId: string) { return this.projects.restoreTrashItem(userId, itemId); }
  deleteTrashPermanently(userId: string, itemId: string) { return this.projects.deleteTrashPermanently(userId, itemId); }
  emptyTrash(userId: string) { return this.projects.emptyTrash(userId); }

  // === Projects in the recycle bin ===
  moveProjectToTrash(userId: string, projectId: string) { return this.projects.moveProjectToTrash(userId, projectId); }
  getTrashedProjects(userId: string) { return this.projects.getTrashedProjects(userId); }
  getTrashedProjectIds(userId: string, projectIds?: string[]) { return this.projects.getTrashedProjectIds(userId, projectIds); }
  restoreTrashedProjects(userId: string, projectIds: string[]) { return this.projects.restoreTrashedProjects(userId, projectIds); }
  deleteProjectTrashItems(userId: string, projectId: string) { return this.projects.deleteProjectTrashItems(userId, projectId); }

  // === Library Trash ===
  moveLibraryItemsToTrash(userId: string, libraryId: string, itemIds: string[]) { return this.libraries.moveLibraryItemsToTrash(userId, libraryId, itemIds); }
  getLibraryTrashItems(userId: string) { return this.libraries.getLibraryTrashItems(userId); }
  restoreLibraryTrashItems(userId: string, itemIds: string[]) { return this.libraries.restoreLibraryTrashItems(userId, itemIds); }
  deleteLibraryTrashPermanently(userId: string, itemIds?: string[]) { return this.libraries.deleteLibraryTrashPermanently(userId, itemIds); }

  // === Export CRUD ===
  getExportTasks(userId: string, projectId: string) { return this.projects.getExportTasks(userId, projectId); }
  getAllExportTasks(userId: string, page?: number, limit?: number) { return this.projects.getAllExportTasks(userId, page, limit); }
  getCompletedExportTasksMissingSize(userId: string) { return this.projects.getCompletedExportTasksMissingSize(userId); }
  getExportTask(userId: string, taskId: string) { return this.projects.getExportTask(userId, taskId); }
  saveExportTask(userId: string, taskId: string, data: any) { return this.projects.saveExportTask(userId, taskId, data); }
  updateExportTask(userId: string, taskId: string, data: any) { return this.projects.updateExportTask(userId, taskId, data); }
  listExportTaskKeys(userId?: string) { return this.projects.listExportTaskKeys(userId); }
  deleteExportTask(userId: string, taskId: string) { return this.projects.deleteExportTask(userId, taskId); }
  // Queue operations
  claimNextExportTask(workerId: string) { return this.projects.claimNextExportTask(workerId); }
  heartbeatExportTask(taskId: string) { return this.projects.heartbeatExportTask(taskId); }
  reapStaleExportTasks(thresholdMinutes?: number) { return this.projects.reapStaleExportTasks(thresholdMinutes); }

  // === Project import CRUD + Queue ===
  getProjectImportTasks(userId: string, page?: number, limit?: number) { return this.projects.getProjectImportTasks(userId, page, limit); }
  getProjectImportTask(userId: string, taskId: string) { return this.projects.getProjectImportTask(userId, taskId); }
  listProjectImportTaskKeys(userId?: string) { return this.projects.listProjectImportTaskKeys(userId); }
  saveProjectImportTask(userId: string, taskId: string, data: any) { return this.projects.saveProjectImportTask(userId, taskId, data); }
  deleteProjectImportTask(userId: string, taskId: string) { return this.projects.deleteProjectImportTask(userId, taskId); }
  claimNextProjectImportTask(workerId: string) { return this.projects.claimNextProjectImportTask(workerId); }
  heartbeatProjectImportTask(taskId: string) { return this.projects.heartbeatProjectImportTask(taskId); }
  reapStaleProjectImportTasks(thresholdMinutes?: number) { return this.projects.reapStaleProjectImportTasks(thresholdMinutes); }

  // === Delivery Task CRUD + Queue ===
  saveDeliveryTask(userId: string, taskId: string, data: any) { return this.projects.saveDeliveryTask(userId, taskId, data); }
  getDeliveryTask(userId: string, taskId: string) { return this.projects.getDeliveryTask(userId, taskId); }
  listActiveDeliveryTasks(userId: string) { return this.projects.listActiveDeliveryTasks(userId); }
  deleteDeliveryTask(userId: string, taskId: string) { return this.projects.deleteDeliveryTask(userId, taskId); }
  claimNextDeliveryTask(workerId: string) { return this.projects.claimNextDeliveryTask(workerId); }
  heartbeatDeliveryTask(taskId: string) { return this.projects.heartbeatDeliveryTask(taskId); }
  reapStaleDeliveryTasks(thresholdMinutes?: number) { return this.projects.reapStaleDeliveryTasks(thresholdMinutes); }

  // === Legacy / Migration ===
  getUserData(userId: string) { return this.data.getUserData(userId); }
  saveAllData(data: AppData) { return this.data.saveAllData(data); }
  autoImportJson(dataDir: string) { return this.data.autoImportJson(dataDir); }
  getAllUserItems(userId: string) { return this.projects.getAllUserItems(userId); }
  getStorageUsageAggregate(userId: string) { return this.projects.getStorageUsageAggregate(userId); }
  getAlbumStatsByProject(userId: string, projectIds: string[]) { return this.projects.getAlbumStatsByProject(userId, projectIds); }
  getHdrGainMapBytes(userId: string, projectIds?: string[]) { return this.projects.getHdrGainMapBytes(userId, projectIds); }
  getProjectSizes(userId: string, projectIds: string[]) { return this.projects.getProjectSizes(userId, projectIds); }
}
