// Kept out of project-service so edit-session-service can use it without an import cycle.
export class ProjectAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectAccessDeniedError';
  }
}
