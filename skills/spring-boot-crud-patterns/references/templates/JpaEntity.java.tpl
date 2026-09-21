package $package.infrastructure.persistence;

import jakarta.persistence.*;
$extra_imports
$jpa_rel_imports
$lombok_model_imports

@Entity
@Table(name = "$table_name")$jpa_class_annotations_block
public class ${entity}Entity {

$jpa_fields_decls

$jpa_rel_fields_decls

    $jpa_no_args_ctor

    // Full constructor (optional, can be removed if not needed)
    public ${entity}Entity($jpa_ctor_params) {
$jpa_assigns
    }

$jpa_getters_setters

$jpa_rel_getters_setters
}
