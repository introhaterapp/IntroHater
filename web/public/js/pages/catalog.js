/* extracted from docs/catalog.html script 1 */
// Copy-only DataTables defaults for this page. catalog.js passes
        // its own language options for emptyTable/processing, which win
        // over these defaults; the keys below are ones it does not set.
        // This classic script runs before the deferred catalog.js, and
        // the DataTable itself is only created on DOMContentLoaded.
        if (window.jQuery && window.jQuery.fn && window.jQuery.fn.dataTable) {
            window.jQuery.extend(true, window.jQuery.fn.dataTable.defaults, {
                language: {
                    searchPlaceholder: 'e.g. The Office',
                    zeroRecords: 'No shows match your search. Check the spelling, or try a shorter name — for example, just "Office".'
                }
            });
        }
        // Error state: if the catalog request fails, show the retry box
        // above and let the button reload the table's data.
        document.addEventListener('DOMContentLoaded', () => {
            if (!window.jQuery) return;
            const $table = window.jQuery('#catalogTable');
            $table.on('error.dt', () => {
                document.getElementById('catalog-error')?.classList.remove('d-none');
            });
            document.getElementById('catalogRetryBtn')?.addEventListener('click', () => {
                document.getElementById('catalog-error')?.classList.add('d-none');
                if ($table.DataTable) {
                    $table.DataTable().ajax.reload();
                }
            });
        });
