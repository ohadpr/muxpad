import { useEffect } from 'react';
import { brandTitle } from './lib/team';

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    const previous = document.title;
    document.title = brandTitle(title);
    return () => {
      document.title = previous;
    };
  }, [title]);
}
