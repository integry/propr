import { Link, useLocation } from 'react-router-dom';
import type { CurrentUser } from '../api/proprTypes';

export function SignedOutLink({ user, isDemoMode, onClick }: {
  user: CurrentUser | null;
  isDemoMode: boolean;
  onClick?: () => void;
}) {
  const { pathname, search, hash } = useLocation();
  if (user || isDemoMode) return null;
  return <Link className="whitespace-nowrap rounded p-2 text-sm font-medium text-teal-700"
    to="/login" state={{ from: `${pathname}${search}${hash}` }} onClick={onClick}>Sign in</Link>;
}
