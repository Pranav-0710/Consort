import { Link } from 'react-router';

import { usePageTitle } from '../../app/Layout';
import { ROUTES } from '../../app/routes';
import { ResourceView } from '../../components/Resource';
import { useResource } from '../../data/context';
import type { ProjectList } from '../../data/types';

const ROLE_NAMES = { reader: 'Reader', contributor: 'Contributor', admin: 'Admin' } as const;

/** The projects the viewer is a member of, each as its own coordinator says. */
export function ProjectsScreen() {
  usePageTitle('Your projects');
  const projects = useResource<ProjectList>((s, listener) => s.projects(listener), 'projects');

  return (
    <ResourceView resource={projects}>
      {(value: ProjectList) => (
        <>
          <h1>Your projects</h1>
          {value.incomplete && (
            <p role="status" className="notice">
              Some projects couldn’t be reached, so they aren’t listed. Reload to try again.
            </p>
          )}
          {value.projects.length === 0 ? (
            <p>You aren’t a member of any project yet. Ask a teammate for an invitation link.</p>
          ) : (
            <ul className="card-list">
              {value.projects.map((project) => (
                <li key={project.project_id} className="card">
                  <h2>
                    <Link to={ROUTES.project(project.project_id)}>{project.name}</Link>
                  </h2>
                  <p className="muted">
                    {project.repository_remote} · {ROLE_NAMES[project.role]}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </ResourceView>
  );
}
