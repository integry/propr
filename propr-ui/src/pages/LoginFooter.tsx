export function LoginFooter() {
  return (
    <footer className="w-full border-t border-gray-100 bg-white/80 px-4 py-3 text-center text-[11px] leading-tight text-gray-400 dark:border-gray-800 dark:bg-gray-900/80 dark:text-gray-500">
      <a
        href="https://propr.dev"
        target="_blank"
        rel="noopener noreferrer"
        className="hover:text-gray-600 hover:underline"
      >
        ProPR
      </a>{' '}
      v{__APP_VERSION__} <span className="mx-1">·</span> © {new Date().getFullYear()} Rinalds Uzkalns
    </footer>
  );
}
