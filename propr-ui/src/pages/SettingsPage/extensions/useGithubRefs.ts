import { useEffect, useState } from 'react';
import { listGithubSkillRefs, type GithubSkillRef } from '../../../api/extensionProfilesApi';

/** Branches and tags of a valid repository, and the loading status. */
export function useGithubRefs(repository: string, valid: boolean) {
  const [refs, setRefs] = useState<GithubSkillRef[]>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    let active = true;
    setRefs([]); setStatus('');
    if (valid) {
      setStatus('Loading branches and tags…');
      void listGithubSkillRefs(repository).then(result => {
        if (active) { setRefs(result.refs); setStatus(result.refs.length ? '' : 'No branches or tags available.'); }
      }).catch(() => { if (active) setStatus('Branches and tags unavailable. Enter an exact commit instead.'); });
    }
    return () => { active = false; };
  }, [repository, valid]);
  return { refs, status, setStatus };
}
