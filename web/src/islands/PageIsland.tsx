import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';

export default function PageIsland({ name, children }: { name: string; children?: ComponentChildren }) {
    useEffect(() => {
        document.documentElement.dataset.island = name;
    }, [name]);
    return <div class="page-island" data-island={name}>{children}</div>;
}
