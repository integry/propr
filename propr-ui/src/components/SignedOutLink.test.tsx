import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { expect, it } from 'vitest';
import { SignedOutLink } from './SignedOutLink';

function LoginProbe() {
  const location = useLocation();
  return <p>{location.state.from}</p>;
}

it('returns a signed-out operator to the selected page, query and fragment after sign-in', () => {
  render(<MemoryRouter initialEntries={['/repositories?flow=abc#settings']}><Routes>
    <Route path="/repositories" element={<SignedOutLink user={null} isDemoMode={false} />} />
    <Route path="/login" element={<LoginProbe />} />
  </Routes></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'Sign in' }));
  expect(screen.getByText('/repositories?flow=abc#settings')).toBeInTheDocument();
});

it('does not ask a demo visitor to sign in', () => {
  render(<MemoryRouter><SignedOutLink user={null} isDemoMode /></MemoryRouter>);
  expect(screen.queryByRole('link')).toBeNull();
});
