import React from 'react';
import { useNavbarMobileSidebar } from '@docusaurus/theme-common/internal';

/** The site's one entry point to the assistant. Search has its own box and shortcut. */
export default function AskNavbarItem({ mobile }: { mobile?: boolean }) {
  const sidebar = useNavbarMobileSidebar();
  const open = () => {
    if (mobile) sidebar.toggle();
    window.dispatchEvent(new CustomEvent('open-blueprint-assistant'));
  };
  if (mobile) {
    return (
      <li className="menu__list-item">
        <button type="button" className="menu__link clean-btn" onClick={open}>Ask the assistant</button>
      </li>
    );
  }
  return (
    <button type="button" className="navbar__item navbar__link clean-btn" onClick={open}>Ask</button>
  );
}
