import React, { Suspense, lazy, useEffect, useState } from 'react';

// Loaded on first use, so pages do not pay for the assistant's knowledge base.
const ChatbotModal = lazy(() => import('./ChatbotModal'));

/** Listens for the navbar and homepage "Ask" buttons, which dispatch `open-blueprint-assistant`. */
export default function ChatbotLauncher() {
  const [isOpen, setIsOpen] = useState(false);
  const [used, setUsed] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    const onOpen = () => {
      setUsed(true);
      setIsOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('open-blueprint-assistant', onOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('open-blueprint-assistant', onOpen);
    };
  }, []);

  if (!used) return null;
  return (
    <Suspense fallback={null}>
      <ChatbotModal isOpen={isOpen} onClose={() => setIsOpen(false)} />
    </Suspense>
  );
}
