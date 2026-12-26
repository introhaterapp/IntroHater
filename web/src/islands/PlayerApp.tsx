/**
 * Web player island (SPEC v2 section 3): the shared player core
 * and shell from the extension's webplayer, ported to Preact with
 * web adapters (localStorage state, gated provider panels). All
 * player styles are scoped under .ihp and mapped to the site
 * theme, so nothing here restyles the rest of the site.
 */
import App from '../player/App';
import '../player/player.css';

export default function PlayerApp() {
    return (
        <div className="ihp">
            <App />
        </div>
    );
}
