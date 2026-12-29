<?php

add_action('init', 'viable_register_project_cpt');

function viable_register_project_cpt() {
    register_post_type('project', [
        'labels' => [
            'name' => 'Projects',
            'singular_name' => 'Project',
            'add_new_item' => 'Add new project',
            'edit_item' => 'Edit project',
        ],
        'public' => true,
        'publicly_queryable' => true,
        'show_ui' => true,
        'show_in_menu' => true,
        'query_var' => true,
        'menu_icon' => 'dashicons-admin-site-alt3',
        'supports' => ['title', 'editor'],
        'has_archive' => true,
        'rewrite' => ['slug' => 'projects'],
        'show_in_rest' => true,
    ]);
}

add_filter('rest_prepare_project', 'viable_hide_article_completion_flag_from_public_rest', 10, 3);

function viable_hide_article_completion_flag_from_public_rest($response, $post, $request) {
    if (current_user_can('edit_post', $post->ID) || !isset($response->data['acf'])) {
        return $response;
    }

    unset($response->data['acf']['article_completion_pending']);
    return $response;
}

// Forzar flush de rewrite rules al activar el plugin
register_activation_hook(VIABLE_PATH . 'viable.php', 'viable_flush_rewrite_rules');

function viable_flush_rewrite_rules() {
    viable_register_project_cpt();
    flush_rewrite_rules();
}

add_action('wp_enqueue_scripts', function () {
    // Solo cargar en posts singulares que tengan proyectos relacionados O en páginas de proyectos
    if (is_singular('post')) {
        $projects = get_field('related_projects');
        if (!$projects) {
            return;
        }
    } elseif (is_singular('project')) {
        $code = get_field('code');
        if (!$code) {
            return;
        }
    } else {
        return;
    }
    
    wp_enqueue_style(
        'leaflet',
        'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'
    );

    wp_enqueue_script(
        'leaflet',
        'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
        [],
        null,
        true
    );

    viable_register_map_layers_script();

    wp_enqueue_script(
        'viable-map',
        VIABLE_URL . 'viable-map.js',
        ['leaflet', 'viable-map-layers'],
        file_exists(VIABLE_PATH . 'viable-map.js') ? filemtime(VIABLE_PATH . 'viable-map.js') : null,
        true
    );

});

/**
 * Devuelve el ID de OTRO proyecto que ya usa el código, o 0 si está libre.
 */
function viable_find_project_by_code($code, $exclude_id = 0) {
    $code = trim((string) $code);
    if ($code === '') {
        return 0;
    }

    $args = [
        'post_type' => 'project',
        'post_status' => 'any',
        'posts_per_page' => 1,
        'fields' => 'ids',
        'meta_query' => [[
            'key' => 'code',
            'value' => $code,
            'compare' => '=',
        ]],
    ];
    if ($exclude_id) {
        $args['post__not_in'] = [(int) $exclude_id];
    }

    $ids = get_posts($args);
    return $ids ? (int) $ids[0] : 0;
}

/**
 * Mensaje de código duplicado que identifica al proyecto que lo tiene.
 */
function viable_duplicate_code_message($code, $project_id) {
    $status = get_post_status_object(get_post_status($project_id));

    return sprintf(
        'El código "%s" ya lo usa el proyecto "%s" (#%d, %s).',
        sanitize_text_field(wp_unslash($code)),
        wp_strip_all_tags(get_post_field('post_title', $project_id, 'raw')) ?: 'sin título',
        $project_id,
        $status ? $status->label : 'estado desconocido'
    );
}

/**
 * Listado de admin: columna Código, ordenable e incluida en el buscador.
 */
add_filter('manage_project_posts_columns', 'viable_project_admin_columns');

function viable_project_admin_columns($columns) {
    $new_columns = [];
    foreach ($columns as $key => $label) {
        $new_columns[$key] = $label;
        if ($key === 'title') {
            $new_columns['project_code'] = 'Código';
        }
    }
    return $new_columns;
}

add_action('manage_project_posts_custom_column', 'viable_project_admin_column_content', 10, 2);

function viable_project_admin_column_content($column, $post_id) {
    if ($column === 'project_code') {
        $code = trim((string) get_post_meta($post_id, 'code', true));
        echo $code !== '' ? esc_html($code) : '—';
    }
}

add_filter('manage_edit-project_sortable_columns', 'viable_project_admin_sortable_columns');

function viable_project_admin_sortable_columns($columns) {
    $columns['project_code'] = 'project_code';
    return $columns;
}

function viable_is_project_admin_list_query($query) {
    global $pagenow;
    return is_admin()
        && $pagenow === 'edit.php'
        && $query->is_main_query()
        && $query->get('post_type') === 'project';
}

add_filter('posts_search', 'viable_project_admin_search_by_code', 10, 2);

function viable_project_admin_search_by_code($search, $query) {
    global $wpdb;

    $term = trim((string) $query->get('s'));
    if ($search === '' || $term === '' || !viable_is_project_admin_list_query($query)) {
        return $search;
    }

    // $search viene como " AND (...)": se amplía con los que coinciden por código
    return " AND ((1=1 $search)" . $wpdb->prepare(
        " OR {$wpdb->posts}.ID IN (
            SELECT post_id FROM {$wpdb->postmeta} WHERE meta_key = 'code' AND meta_value LIKE %s
        ))",
        '%' . $wpdb->esc_like($term) . '%'
    );
}

add_filter('posts_orderby', 'viable_project_admin_order_by_code', 10, 2);

function viable_project_admin_order_by_code($orderby, $query) {
    global $wpdb;

    if ($query->get('orderby') !== 'project_code' || !viable_is_project_admin_list_query($query)) {
        return $orderby;
    }

    // Subconsulta y no meta_key, para no ocultar los proyectos sin código
    $order = strtoupper((string) $query->get('order')) === 'DESC' ? 'DESC' : 'ASC';
    return "(SELECT MAX(meta_value) FROM {$wpdb->postmeta}
        WHERE post_id = {$wpdb->posts}.ID AND meta_key = 'code') $order, {$wpdb->posts}.ID $order";
}

function viable_project_state_number($state) {
    $state_numbers = [
        'Proyecto' => 0,
        'En licitación' => 10,
        'Adjudicado' => 20,
        'En obras' => 30,
        'Paralizado' => 40,
        'Finalizado' => 50,
        'Cancelado' => 60,
    ];

    return $state_numbers[(string) $state] ?? null;
}

function viable_project_state_progress_error($state, $progress) {
    if (!is_numeric($progress) || (float) $progress <= 0) {
        return false;
    }

    $state_number = viable_project_state_number($state);
    if ($state_number !== null && $state_number >= 30) {
        return false;
    }

    return new WP_Error(
        'viable_invalid_state_for_progress',
        'Con avance mayor a 0, el estado debe ser En obras, Paralizado, Finalizado o Cancelado.',
        ['status' => 400]
    );
}

function viable_validate_project_state_admin_save() {
    if (!isset($_POST['post_type']) || $_POST['post_type'] !== 'project') {
        return;
    }

    $acf_data = isset($_POST['acf']) ? $_POST['acf'] : [];
    $post_id = (int) ($_POST['post_ID'] ?? 0);
    $state = isset($acf_data['field_697e0812309f5'])
        ? $acf_data['field_697e0812309f5']
        : get_field('state', $post_id);
    $progress = isset($acf_data['field_697e086f309f6'])
        ? $acf_data['field_697e086f309f6']
        : get_field('progress', $post_id);

    $error = viable_project_state_progress_error($state, $progress);
    if ($error) {
        acf_add_validation_error('acf[field_697e0812309f5]', $error->get_error_message());
    }
}

add_action('acf/validate_save_post', 'viable_validate_project_state_admin_save');

/**
 * Validación de código único — wp-admin.
 */
add_action('acf/validate_save_post', 'viable_validate_project_code_admin_save');

function viable_validate_project_code_admin_save() {
    if (!isset($_POST['post_type']) || $_POST['post_type'] !== 'project') {
        return;
    }

    $acf_data = isset($_POST['acf']) ? $_POST['acf'] : [];
    $code = isset($acf_data['field_697e0502309ee']) ? $acf_data['field_697e0502309ee'] : '';
    $post_id = isset($_POST['post_ID']) ? (int) $_POST['post_ID'] : 0;

    $existing_id = viable_find_project_by_code($code, $post_id);
    if ($existing_id) {
        acf_add_validation_error('acf[field_697e0502309ee]', esc_html(viable_duplicate_code_message($code, $existing_id)));
    }
}

/**
 * Validación de código único — REST API.
 */
add_filter('rest_pre_insert_project', 'viable_validate_project_code_rest_save', 10, 2);
add_filter('rest_pre_insert_project', 'viable_validate_project_state_rest_save', 10, 2);

function viable_validate_project_code_rest_save($prepared_post, $request) {
    $acf = $request->get_param('acf');
    if (!is_array($acf) || !array_key_exists('code', $acf)) {
        return $prepared_post;
    }

    $post_id = isset($prepared_post->ID) ? (int) $prepared_post->ID : 0;

    $existing_id = viable_find_project_by_code($acf['code'], $post_id);
    if ($existing_id) {
        return new WP_Error('viable_duplicate_code', viable_duplicate_code_message($acf['code'], $existing_id), ['status' => 400]);
    }

    return $prepared_post;
}

function viable_validate_project_state_rest_save($prepared_post, $request) {
    if (is_wp_error($prepared_post)) {
        return $prepared_post;
    }

    $acf = $request->get_param('acf');
    $post_id = isset($prepared_post->ID) ? (int) $prepared_post->ID : 0;
    $state = is_array($acf) && array_key_exists('state', $acf)
        ? $acf['state']
        : ($post_id ? get_field('state', $post_id) : 'Proyecto');
    $progress = is_array($acf) && array_key_exists('progress', $acf)
        ? $acf['progress']
        : ($post_id ? get_field('progress', $post_id) : 0);

    $error = viable_project_state_progress_error($state, $progress);
    return $error ?: $prepared_post;
}

