import React from 'react';
import ProjectCard from './ProjectCard';
import useProjectImportStatuses from './useProjectImportStatuses';

export default function ProjectCards({ items, previewScope, onOpen, onHoverIntent, demo = false }) {
  const projectImportStatuses = useProjectImportStatuses(items, {
    userId: previewScope?.userId, unitId: previewScope?.unitId, demo,
  });
  return items.map(project => <ProjectCard key={project.id} {...project}
    previewScope={previewScope} importStatus={projectImportStatuses[project.id]} onHoverIntent={onHoverIntent}
    onClick={() => onOpen(project.id)} onPreviewOpen={photo => onOpen(project.id, photo)} />);
}
