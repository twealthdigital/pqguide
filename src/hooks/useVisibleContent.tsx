import { createContext, useContext, useMemo, type ReactNode } from 'react';
import {
  filterVisibleDocuments,
  filterVisibleMaterials,
  type StudentContentScope,
} from '../core/contentVisibility';
import { useArchiveStore } from './useArchiveStore';

const ContentScopeContext = createContext<StudentContentScope | null>(null);

export function ContentScopeProvider({
  scope,
  children,
}: {
  scope: StudentContentScope | null;
  children: ReactNode;
}) {
  return <ContentScopeContext.Provider value={scope}>{children}</ContentScopeContext.Provider>;
}

/**
 * The past questions and materials the current viewer may see. Students get
 * only their own school, department and level; administrators get everything
 * (their own management rules apply elsewhere).
 */
export function useVisibleContent() {
  const store = useArchiveStore();
  const scope = useContext(ContentScopeContext);
  const documents = useMemo(
    () => filterVisibleDocuments(store.documents, scope),
    [store.documents, scope]
  );
  const materials = useMemo(
    () => filterVisibleMaterials(store.materials, scope),
    [store.materials, scope]
  );
  return { documents, materials, scope };
}
