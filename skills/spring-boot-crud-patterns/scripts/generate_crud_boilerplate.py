#!/usr/bin/env python3
"""
Spring Boot CRUD boilerplate generator

Given an entity spec, scaffold a feature-based CRUD template aligned with the
"Spring Boot CRUD Patterns" skill (domain/application/presentation/infrastructure).

Usage (one line; PowerShell 5.1 does not accept `\` continuations):
  python <skill-base-dir>\scripts\generate_crud_boilerplate.py --spec <skill-base-dir>\assets\specs\product.json --package com.example.product --output .\generated --templates-dir <skill-base-dir>\references\templates [--lombok]

Spec format (JSON preferred; YAML supported if PyYAML is installed and file ends with .yml/.yaml):
{
  "entity": "Product",
  "id": {"name": "id", "type": "Long", "generated": true},
  "fields": [
    {"name": "name", "type": "String"},
    {"name": "price", "type": "BigDecimal"},
    {"name": "inStock", "type": "Boolean"}
  ],
  "relationships": [
    {"name": "category", "type": "ONE_TO_ONE", "target": "Category", "joinColumn": "category_id"}
  ]
}

Notes:
- Renders references/templates/*.tpl; --templates-dir is required (there is no built-in fallback)
- Generates a feature folder with domain/application/presentation/infrastructure subpackages
- Uses Java records for DTOs with jakarta.validation constraints, constructor injection,
  @Transactional, and standard REST codes
- relationships are mapped on {Entity}Entity only; the target entity comes from its own feature
- Keep output as a starting point; adapt to your conventions
"""

import argparse
import json
import os
import re
import sys
from textwrap import dedent
from string import Template

try:
    import yaml  # type: ignore
    _HAS_YAML = True
except Exception:
    _HAS_YAML = False


# ------------------------- Helpers -------------------------

JAVA_TYPE_IMPORTS = {
    "BigDecimal": "import java.math.BigDecimal;",
    "UUID": "import java.util.UUID;",
    "LocalDate": "import java.time.LocalDate;",
    "LocalDateTime": "import java.time.LocalDateTime;",
}

SUPPORTED_SIMPLE_TYPES = {
    # primitive/object pairs default to wrapper types for null-safety in DTOs
    "String": "String",
    "Long": "Long",
    "Integer": "Integer",
    "Boolean": "Boolean",
    "BigDecimal": "BigDecimal",
    "UUID": "UUID",
    "LocalDate": "LocalDate",
    "LocalDateTime": "LocalDateTime",
}

# DtoRequest 的校验注解:Controller 上的 @Valid 要有真实约束,而不是空转
# (SKILL.md 第 6 步「Use Java records for API contracts with jakarta.validation annotations」)。
# 只是类型级的保守默认:对象类型非空、字符串非空白、BigDecimal 非负 —— 业务约束按需调整。
VALIDATION_IMPORTS = "import jakarta.validation.constraints.*;"
DTO_CONSTRAINTS = {
    "String": "@NotBlank",
    "BigDecimal": '@NotNull @DecimalMin("0.0")',
}
DEFAULT_DTO_CONSTRAINT = "@NotNull"


def load_spec(spec_path: str) -> dict:
    with open(spec_path, "r", encoding="utf-8") as f:
        text = f.read()
    if spec_path.endswith('.yml') or spec_path.endswith('.yaml'):
        if not _HAS_YAML:
            raise SystemExit("PyYAML not installed. Install with `pip install pyyaml` or provide JSON spec.")
        return yaml.safe_load(text)
    return json.loads(text)


def camel_to_snake(name: str) -> str:
    import re as _re
    s1 = _re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
    return _re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s1).lower()


def lower_first(s: str) -> str:
    return s[:1].lower() + s[1:] if s else s


def ensure_dir(path: str) -> None:
    os.makedirs(path, exist_ok=True)


def write_file(path: str, content: str) -> None:
    ensure_dir(os.path.dirname(path))
    with open(path, "w", encoding="utf-8") as f:
        # 统一去掉首尾空白:dedent 模板和 heredoc 式 README 都会带出多余空行
        f.write(content.strip() + "\n")


def qualify_imports(types: list[str]) -> str:
    imports = []
    for t in types:
        imp = JAVA_TYPE_IMPORTS.get(t)
        if imp and imp not in imports:
            imports.append(imp)
    return "\n".join(imports)


# ------------------------- Template loading -------------------------


def load_template_text(templates_dir: str | None, filename: str) -> str | None:
    if not templates_dir:
        return None
    candidate = os.path.join(templates_dir, filename)
    if os.path.isfile(candidate):
        with open(candidate, "r", encoding="utf-8") as f:
            return f.read()
    return None


def render_template_file(templates_dir: str | None, filename: str, placeholders: dict) -> str | None:
    text = load_template_text(templates_dir, filename)
    if text is None:
        return None
    try:
        return Template(text).safe_substitute(placeholders).rstrip() + "\n"
    except Exception:
        # On any template error, fall back to defaults
        return None


# ------------------------- Main -------------------------


def main():
    parser = argparse.ArgumentParser(description="Generate Spring Boot CRUD boilerplate from entity spec")
    parser.add_argument("--spec", required=True, help="Path to entity spec (JSON or YAML)")
    parser.add_argument("--package", required=True, help="Base package, e.g., com.example.product")
    parser.add_argument("--output", default="./generated", help="Output root directory")
    parser.add_argument("--lombok", action="store_true", help="Use Lombok annotations for getters/setters where applicable")
    parser.add_argument("--templates-dir", help="Directory with override templates (*.tpl). If omitted, auto-detects ../templates relative to this script if present.")
    args = parser.parse_args()

    spec = load_spec(args.spec)

    entity = spec.get("entity")
    if not entity or not re.match(r"^[A-Z][A-Za-z0-9_]*$", entity):
        raise SystemExit("Spec 'entity' must be a PascalCase identifier, e.g., 'Product'")

    id_spec = spec.get("id") or {"name": "id", "type": "Long", "generated": True}
    if id_spec["type"] not in SUPPORTED_SIMPLE_TYPES:
        raise SystemExit(f"Unsupported id type: {id_spec['type']}")

    fields = spec.get("fields", [])
    relationships = spec.get("relationships", [])
    if relationships:
        # 关联会渲染进 {Entity}Entity(见下面的 jpa_rel_* 片段),但两件事仍要说清楚,否则用户会以为
        # 关联已经端到端打通:①领域聚合 / Mapper / Adapter 只带 fields;②关联目标实体属于别的 feature,
        # 得单独跑一次本脚本生成。
        print(
            f"warning: {len(relationships)} relationships are mapped on {entity}Entity only. The domain "
            "aggregate, mapper and adapter carry 'fields' only, and every relationship target needs its own "
            "generated feature (run this script for the target entity as well).",
            file=sys.stderr,
        )
    for f in fields:
        if f["type"] not in SUPPORTED_SIMPLE_TYPES:
            raise SystemExit(f"Unsupported field type: {f['name']} -> {f['type']}")

    base_pkg = args.package

    out_root = os.path.abspath(args.output)
    java_root = os.path.join(out_root, "src/main/java", base_pkg.replace(".", "/"))

    # Paths
    paths = {
        "domain_model": os.path.join(java_root, "domain/model", f"{entity}.java"),
        "domain_repo": os.path.join(java_root, "domain/repository", f"{entity}Repository.java"),
        "domain_service": os.path.join(java_root, "domain/service", f"{entity}Service.java"),
        "jpa_entity": os.path.join(java_root, "infrastructure/persistence", f"{entity}Entity.java"),
        "spring_data_repo": os.path.join(java_root, "infrastructure/persistence", f"{entity}JpaRepository.java"),
        "persistence_adapter": os.path.join(java_root, "infrastructure/persistence", f"{entity}RepositoryAdapter.java"),
        "app_service_create": os.path.join(java_root, "application/service", f"Create{entity}Service.java"),
        "app_service_get": os.path.join(java_root, "application/service", f"Get{entity}Service.java"),
        "app_service_update": os.path.join(java_root, "application/service", f"Update{entity}Service.java"),
        "app_service_delete": os.path.join(java_root, "application/service", f"Delete{entity}Service.java"),
        "app_service_list": os.path.join(java_root, "application/service", f"List{entity}Service.java"),
        "mapper": os.path.join(java_root, "application/mapper", f"{entity}Mapper.java"),
        "dto_req": os.path.join(java_root, "presentation/dto", f"{entity}Request.java"),
        "dto_res": os.path.join(java_root, "presentation/dto", f"{entity}Response.java"),
        "dto_page": os.path.join(java_root, "presentation/dto", "PageResponse.java"),
        "dto_error": os.path.join(java_root, "presentation/dto", "ErrorResponse.java"),
        "controller": os.path.join(java_root, "presentation/rest", f"{entity}Controller.java"),
        "global_exception_handler": os.path.join(java_root, "presentation/rest", "GlobalExceptionHandler.java"),
        "ex_not_found": os.path.join(java_root, "application/exception", f"{entity}NotFoundException.java"),
        "ex_exist": os.path.join(java_root, "application/exception", f"{entity}ExistException.java"),
        "entity_exception_handler": os.path.join(java_root, "presentation/rest", f"{entity}ExceptionHandler.java"),
    }

    # Resolve templates directory (required; no fallback to built-ins)
    script_dir = os.path.dirname(os.path.abspath(__file__))
    default_templates_dir = os.path.normpath(os.path.join(script_dir, "..", "templates"))
    templates_dir = args.templates_dir or (default_templates_dir if os.path.isdir(default_templates_dir) else None)
    if not templates_dir or not os.path.isdir(templates_dir):
        raise SystemExit("Templates directory not found. Provide --templates-dir or create: " + default_templates_dir)

    required_templates = [
        "DomainModel.java.tpl",
        "DomainRepository.java.tpl",
        "DomainService.java.tpl",
        "JpaEntity.java.tpl",
        "SpringDataRepository.java.tpl",
        "PersistenceAdapter.java.tpl",
        "CreateService.java.tpl",
        "GetService.java.tpl",
        "UpdateService.java.tpl",
        "DeleteService.java.tpl",
        "ListService.java.tpl",
        "Mapper.java.tpl",
        "DtoRequest.java.tpl",
        "DtoResponse.java.tpl",
        "PageResponse.java.tpl",
        "ErrorResponse.java.tpl",
        "Controller.java.tpl",
        "GlobalExceptionHandler.java.tpl",
        "NotFoundException.java.tpl",
        "ExistException.java.tpl",
        "EntityExceptionHandler.java.tpl",
    ]
    missing = [name for name in required_templates if load_template_text(templates_dir, name) is None]
    if missing:
        raise SystemExit("Missing required templates: " + ", ".join(missing) + " in " + templates_dir)

    # Build dynamic code fragments for templates
    all_fields = [id_spec, *fields]
    used_types = {f["type"] for f in all_fields}
    extra_imports = qualify_imports(sorted(used_types))

    def cap(s: str) -> str:
        return s[:1].upper() + s[1:] if s else s

    # Domain fragments
    final_kw = "" if args.lombok else "final "
    domain_fields_decls = "\n".join([f"    private {final_kw}{f['type']} {f['name']};" for f in all_fields])
    domain_ctor_params = ", ".join([f"{f['type']} {f['name']}" for f in all_fields])
    domain_assigns = "\n".join([f"        this.{f['name']} = {f['name']};" for f in all_fields])
    domain_getters = ("\n".join([f"    public {f['type']} get{cap(f['name'])}() {{ return {f['name']}; }}" for f in all_fields]) if not args.lombok else "")
    model_constructor_block = (f"    private {entity}({domain_ctor_params}) {{\n{domain_assigns}\n    }}" if not args.lombok else "")
    all_names_csv = ", ".join([f["name"] for f in all_fields])

    # JPA fragments
    def _jpa_field_decl(f: dict) -> str:
        if f is id_spec:
            lines = ["    @Id"]
            if bool(id_spec.get("generated", False)) and id_spec["type"] in ("Long", "Integer"):
                lines.append("    @GeneratedValue(strategy = GenerationType.IDENTITY)")
            lines.append(f"    private {f['type']} {f['name']};")
            return "\n".join(lines)
        return f"    @Column(nullable = false)\n    private {f['type']} {f['name']};"
    jpa_fields_decls = "\n".join([_jpa_field_decl(f) for f in all_fields])
    jpa_ctor_params = domain_ctor_params
    jpa_assigns = "\n".join([f"        this.{f['name']} = {f['name']};" for f in all_fields])
    # 非 lombok 模式下 JPA 实体必须自带 getter/setter:ProductRepositoryAdapter 会调 e.getId() 等,
    # 只靠 Lombok 生成的话「不带 --lombok」的产物根本编译不过;lombok 模式下留空,避免方法重复定义。
    jpa_getters_setters = ("\n".join([
        f"    public {f['type']} get{cap(f['name'])}() {{ return {f['name']}; }}\n    public void set{cap(f['name'])}({f['type']} {f['name']}) {{ this.{f['name']} = {f['name']}; }}" for f in all_fields
    ]) if not args.lombok else "")

    # ------------------------- JPA 关联片段 -------------------------
    # 关联只落在 {Entity}Entity 上(领域聚合保持无框架),语义与旧内置实现一致(该内置代码已删除):
    # ONE_TO_ONE → @OneToOne(mappedBy 双向 / 否则 @JoinColumn);ONE_TO_MANY / MANY_TO_MANY →
    # Set<XEntity>(带初始化)+ 可选 @JoinTable。--lombok 时访问器交给 Lombok。
    rel_imports, rel_fields, rel_accessors = [], [], []
    need_set_import = False
    for r in relationships or []:
        rtype = (r.get("type") or "").upper() if isinstance(r, dict) else ""
        if not isinstance(r, dict) or not r.get("name") or not r.get("target") or rtype not in {"ONE_TO_ONE", "ONE_TO_MANY", "MANY_TO_MANY"}:
            print(
                f"warning: relationship {r!r} skipped: need name/target and type in "
                "ONE_TO_ONE / ONE_TO_MANY / MANY_TO_MANY",
                file=sys.stderr,
            )
            continue
        rname, rtarget = r["name"], r["target"]
        # 关联目标实体与本实体同包({base_pkg}.infrastructure.persistence),同包 import 在 Java 里是
        # 多余的,所以不生成;"目标实体要另跑一次生成"这件事由 stderr 警告和 README-GENERATED.md 说明。
        lines = []
        if rtype == "ONE_TO_ONE":
            field_type, init = f"{rtarget}Entity", ""
            if r.get("mappedBy"):
                lines.append(f'    @OneToOne(mappedBy = "{r["mappedBy"]}", fetch = FetchType.LAZY)')
            else:
                lines.append(f'    @OneToOne(fetch = FetchType.LAZY, optional = {str(r.get("optional", True)).lower()})')
                if r.get("joinColumn"):
                    lines.append(f'    @JoinColumn(name = "{r["joinColumn"]}")')
        else:
            need_set_import = True
            field_type, init = f"Set<{rtarget}Entity>", " = new java.util.LinkedHashSet<>()"
            if rtype == "ONE_TO_MANY":
                if r.get("mappedBy"):
                    lines.append(f'    @OneToMany(mappedBy = "{r["mappedBy"]}", fetch = FetchType.LAZY)')
                else:
                    lines.append("    @OneToMany(fetch = FetchType.LAZY)")
                    if r.get("joinColumn"):
                        lines.append(f'    @JoinColumn(name = "{r["joinColumn"]}")')
            else:  # MANY_TO_MANY
                lines.append("    @ManyToMany(fetch = FetchType.LAZY)")
                jt = r.get("joinTable") or {}
                if jt.get("name") and jt.get("joinColumn") and jt.get("inverseJoinColumn"):
                    lines.append(
                        f'    @JoinTable(name = "{jt["name"]}", joinColumns = @JoinColumn(name = "{jt["joinColumn"]}"), '
                        f'inverseJoinColumns = @JoinColumn(name = "{jt["inverseJoinColumn"]}"))'
                    )
        lines.append(f"    private {field_type} {rname}{init};")
        rel_fields.append("\n".join(lines))
        if not args.lombok:
            rel_accessors.append(
                f"    public {field_type} get{cap(rname)}() {{ return {rname}; }}\n"
                f"    public void set{cap(rname)}({field_type} {rname}) {{ this.{rname} = {rname}; }}"
            )
    if need_set_import:
        rel_imports.append("import java.util.Set;")
    jpa_rel_imports = "\n".join(rel_imports)
    jpa_rel_fields_decls = "\n".join(rel_fields)
    jpa_rel_getters_setters = "\n".join(rel_accessors)

    # DTO components
    id_generated = bool(id_spec.get("generated", False))
    dto_response_components = ", ".join([f"{f['type']} {f['name']}" for f in all_fields])
    dto_request_fields = (fields if id_generated else all_fields)
    dto_request_components = ", ".join([
        f"{DTO_CONSTRAINTS.get(f['type'], DEFAULT_DTO_CONSTRAINT)} {f['type']} {f['name']}"
        for f in dto_request_fields
    ])

    # Mapping fragments
    adapter_to_entity_args = ", ".join([f"a.get{cap(f['name'])}()" for f in all_fields])
    adapter_to_domain_args = ", ".join([f"e.get{cap(f['name'])}()" for f in all_fields])
    if id_generated:
        request_all_args = ", ".join(["null", *[f"request.{f['name']}()" for f in fields]])
    else:
        request_all_args = ", ".join([f"request.{id_spec['name']}()", *[f"request.{f['name']}()" for f in fields]])
    response_from_agg_args = ", ".join([f"agg.get{cap(f['name'])}()" for f in all_fields])
    list_map_response_args = ", ".join([f"a.get{cap(f['name'])}()" for f in all_fields])
    update_create_args = ", ".join([id_spec["name"], *[f"request.{f['name']}()" for f in fields]])
    mapper_create_args = ", ".join(["id", *[f"request.{f['name']}()" for f in fields]])
    create_id_arg = ("null" if id_generated else f"request.{id_spec['name']}()")

    # 表名与 REST 资源路径统一取复数(朴素 +s):@Table(name="products") + /v1/products。
    # 依据:references/generator-usage.md「REST controller at /v1/{resources}」、
    # references/templates/README.md「Base path is versioned: /v1/{resources}」,
    # 以及 SKILL.md 里 @Table(name = "products") 的示例。
    table_name = camel_to_snake(entity) + "s"
    base_path = f"/v1/{table_name}"

    # ------------------------- 构造函数注入片段 -------------------------
    # 模板里写作「4 空格缩进 + $xxx_constructor」:片段首行随模板的缩进走,后续行必须自带缩进,
    # 否则生成的构造函数体不缩进(甚至语法错)。--lombok 时由 @RequiredArgsConstructor 生成 → 留空。
    def _ctor(cls: str, deps: list[tuple[str, str]]) -> str:
        if args.lombok:
            return ""
        params = ", ".join(f"{t} {n}" for t, n in deps)
        decl = f"public {cls}({params}) {{"
        if len(decl) > 100 and len(deps) > 1:  # 多依赖时折行,避免一行 160+ 字符
            inner = ",\n        ".join(f"{t} {n}" for t, n in deps)
            decl = f"public {cls}(\n        {inner}) {{"
        assigns = "\n".join(f"        this.{n} = {n};" for _, n in deps)
        return f"{decl}\n{assigns}\n    }}"

    entity_lower = lower_first(entity)
    domain_service_constructor = _ctor(f"{entity}Service", [(f"{entity}Repository", "repository")])
    adapter_constructor = _ctor(f"{entity}RepositoryAdapter", [(f"{entity}JpaRepository", "jpa")])
    controller_constructor = _ctor(f"{entity}Controller", [
        (f"Create{entity}Service", "createService"),
        (f"Get{entity}Service", "getService"),
        (f"Update{entity}Service", "updateService"),
        (f"Delete{entity}Service", "deleteService"),
        (f"List{entity}Service", "listService"),
    ])
    _app_service_deps = [(f"{entity}Service", f"{entity_lower}Service"), (f"{entity}Mapper", "mapper")]
    create_constructor = _ctor(f"Create{entity}Service", _app_service_deps)
    update_constructor = _ctor(f"Update{entity}Service", _app_service_deps)
    get_constructor = _ctor(f"Get{entity}Service", _app_service_deps)
    list_constructor = _ctor(f"List{entity}Service", _app_service_deps)
    delete_constructor = _ctor(f"Delete{entity}Service", [(f"{entity}Service", f"{entity_lower}Service")])

    # Common placeholders for external templates
    # Lombok-related placeholders
    # Domain model should only have @Getter for DDD immutability
    lombok_domain_imports = "import lombok.Getter;" if args.lombok else ""
    lombok_domain_annotations = "@Getter" if args.lombok else ""
    lombok_domain_annotations_block = ("\n" + lombok_domain_annotations) if lombok_domain_annotations else ""

    # JpaEntity.java.tpl:lombok 模式下 getter/setter + protected 无参构造都交给 Lombok(且必须 import
    # AccessLevel,否则 `AccessLevel.PROTECTED` 编译不过);非 lombok 模式下模板自己写 protected 无参
    # 构造,生成物里不能出现任何 lombok 符号(用了就要求项目有 lombok 依赖)。
    lombok_model_imports = ("\n".join([
        "import lombok.Getter;",
        "import lombok.Setter;",
        "import lombok.NoArgsConstructor;",
        "import lombok.AccessLevel;",
    ]) if args.lombok else "")
    jpa_class_annotations_block = ("\n" + "\n".join([
        "@Getter",
        "@Setter",
        "@NoArgsConstructor(access = AccessLevel.PROTECTED)",
    ])) if args.lombok else ""
    jpa_no_args_ctor = "" if args.lombok else f"protected {entity}Entity() {{ /* for JPA */ }}"
    lombok_common_imports = "import lombok.RequiredArgsConstructor;\nimport lombok.extern.slf4j.Slf4j;" if args.lombok else ""
    model_annotations = "@Getter\n@Setter\n@AllArgsConstructor" if args.lombok else ""
    service_annotations = "@RequiredArgsConstructor\n@Slf4j" if args.lombok else ""
    controller_annotations = "@RequiredArgsConstructor\n@Slf4j" if args.lombok else ""
    adapter_annotations = "@RequiredArgsConstructor\n@Slf4j" if args.lombok else ""
    # annotation blocks that include a leading newline when present to avoid empty lines
    service_annotations_block = ("\n" + service_annotations) if service_annotations else ""
    controller_annotations_block = ("\n" + controller_annotations) if controller_annotations else ""
    adapter_annotations_block = ("\n" + adapter_annotations) if adapter_annotations else ""
    model_annotations_block = ("\n" + model_annotations) if model_annotations else ""

    

    # Common placeholders for external templates
    placeholders = {
        "entity": entity,
        "Entity": entity,
        "EntityRequest": f"{entity}Request",
        "EntityResponse": f"{entity}Response",
        "entity_lower": lower_first(entity),
        "package": base_pkg,
        "Package": base_pkg.replace(".", "/"),
        "table_name": table_name,
        "base_path": base_path,
        "id_type": id_spec["type"],
        "id_name": id_spec["name"],
        "id_name_lower": lower_first(id_spec["name"]),
        "id_generated": str(id_generated).lower(),
        "fields": fields,
        "all_fields": all_fields,
        "extra_imports": extra_imports,
        "final_kw": final_kw,
        "domain_fields_decls": domain_fields_decls,
        "domain_ctor_params": domain_ctor_params,
        "domain_assigns": domain_assigns,
        "domain_getters": domain_getters,
        "model_constructor_block": model_constructor_block,
        "all_names_csv": all_names_csv,
        "jpa_fields_decls": jpa_fields_decls,
        "jpa_ctor_params": jpa_ctor_params,
        "jpa_assigns": jpa_assigns,
        "jpa_getters_setters": jpa_getters_setters,
        "jpa_rel_imports": jpa_rel_imports,
        "jpa_rel_fields_decls": jpa_rel_fields_decls,
        "jpa_rel_getters_setters": jpa_rel_getters_setters,
        "validation_imports": VALIDATION_IMPORTS,
        "dto_response_components": dto_response_components,
        "dto_request_components": dto_request_components,
        "adapter_to_entity_args": adapter_to_entity_args,
        "adapter_to_domain_args": adapter_to_domain_args,
        "request_all_args": request_all_args,
        "response_from_agg_args": response_from_agg_args,
        "list_map_response_args": list_map_response_args,
        "update_create_args": update_create_args,
        "mapper_create_args": mapper_create_args,
        "create_id_arg": create_id_arg,
        # Domain-specific Lombok placeholders (DDD-compliant)
        "lombok_domain_imports": lombok_domain_imports,
        "lombok_domain_annotations_block": lombok_domain_annotations_block,
        # Infrastructure/infrastructure Lombok placeholders
        "lombok_model_imports": lombok_model_imports,
        "lombok_common_imports": lombok_common_imports,
        "model_annotations": model_annotations,
        "service_annotations": service_annotations,
        "controller_annotations": controller_annotations,
        "adapter_annotations": adapter_annotations,
        "service_annotations_block": service_annotations_block,
        "controller_annotations_block": controller_annotations_block,
        "adapter_annotations_block": adapter_annotations_block,
        "model_annotations_block": model_annotations_block,
        # DTO 名(Mapper.java.tpl 用;模板用 $dto_request / $dto_response)
        "dto_request": f"{entity}Request",
        "dto_response": f"{entity}Response",
        # JpaEntity 的 lombok 开关(模板不再硬写 lombok 注解)
        "jpa_class_annotations_block": jpa_class_annotations_block,
        "jpa_no_args_ctor": jpa_no_args_ctor,
        # 构造函数注入片段(见文件上方 _ctor)
        "controller_constructor": controller_constructor,
        "adapter_constructor": adapter_constructor,
        "create_constructor": create_constructor,
        "update_constructor": update_constructor,
        "get_constructor": get_constructor,
        "list_constructor": list_constructor,
        "delete_constructor": delete_constructor,
        "domain_service_constructor": domain_service_constructor,
    }

    def _render(name, placeholders_dict):
        # safe_substitute 对未定义占位符原样保留,所以模板里出现的每个 $名 都必须在上面的字典里
        # (检查脚本 .skillfix/check-crud-gen.mjs 的 A 段会核对这件事,并扫生成物里的残留 $)。
        c = render_template_file(templates_dir, name, placeholders_dict)
        if c is None: raise SystemExit(f"Template render failed: {name}")
        # 空占位符(如非 --lombok 时的 $lombok_common_imports / $jpa_no_args_ctor)会留下空白行,
        # 这里清掉行尾空白并把连续空行压成一个(见 references/generator-usage.md 对空行的要求)。
        c = re.sub(r"[ \t]+\n", "\n", c)
        c = re.sub(r"\n{3,}", "\n\n", c)
        return re.sub(r"\n\n+(\s*)\}", r"\n\1}", c)  # 收尾空行:占位符为空时残留的 `}` 前空行

    # Write files (templates only, fail on error)
    content = _render("DomainModel.java.tpl", placeholders)
    write_file(paths["domain_model"], content)

    content = _render("DomainRepository.java.tpl", placeholders)
    write_file(paths["domain_repo"], content)

    content = _render("DomainService.java.tpl", placeholders)
    write_file(paths["domain_service"], content)

    content = _render("JpaEntity.java.tpl", placeholders)
    write_file(paths["jpa_entity"], content)

    content = _render("SpringDataRepository.java.tpl", placeholders)
    write_file(paths["spring_data_repo"], content)

    content = _render("PersistenceAdapter.java.tpl", placeholders)
    write_file(paths["persistence_adapter"], content)

    content = _render("CreateService.java.tpl", placeholders)
    write_file(paths["app_service_create"], content)

    content = _render("GetService.java.tpl", placeholders)
    write_file(paths["app_service_get"], content)

    content = _render("UpdateService.java.tpl", placeholders)
    write_file(paths["app_service_update"], content)

    content = _render("DeleteService.java.tpl", placeholders)
    write_file(paths["app_service_delete"], content)

    content = _render("ListService.java.tpl", placeholders)
    write_file(paths["app_service_list"], content)

    content = _render("Mapper.java.tpl", placeholders)
    write_file(paths["mapper"], content)

    content = _render("DtoRequest.java.tpl", placeholders)
    write_file(paths["dto_req"], content)

    content = _render("DtoResponse.java.tpl", placeholders)
    write_file(paths["dto_res"], content)

    # 分页/错误响应:被 List*Service、Controller、两个 @RestControllerAdvice 引用,
    # 不生成就是一堆悬空 import(references/generator-usage.md 明确列在产物清单里)。
    content = _render("PageResponse.java.tpl", placeholders)
    write_file(paths["dto_page"], content)

    content = _render("ErrorResponse.java.tpl", placeholders)
    write_file(paths["dto_error"], content)

    content = _render("Controller.java.tpl", placeholders)
    write_file(paths["controller"], content)

    content = _render("GlobalExceptionHandler.java.tpl", placeholders)
    write_file(paths["global_exception_handler"], content)

    # Exceptions
    content = _render("NotFoundException.java.tpl", placeholders)
    write_file(paths["ex_not_found"], content)

    content = _render("ExistException.java.tpl", placeholders)
    write_file(paths["ex_exist"], content)

    content = _render("EntityExceptionHandler.java.tpl", placeholders)
    write_file(paths["entity_exception_handler"], content)

    # Helpful README
    rel_targets = sorted({
        r["target"] for r in (relationships or [])
        if isinstance(r, dict) and r.get("target")
        and (r.get("type") or "").upper() in {"ONE_TO_ONE", "ONE_TO_MANY", "MANY_TO_MANY"}
    })
    rel_targets_line = (
        "\n    Relationship targets (each needs its own generated feature): "
        + ", ".join(f"{t}Entity" for t in rel_targets)
    ) if rel_targets else ""
    readme = dedent(f"""
    # Generated CRUD Feature: {entity}

    Base package: {base_pkg}

    Structure:
    - domain/model/{entity}.java
    - domain/repository/{entity}Repository.java
    - domain/service/{entity}Service.java
    - infrastructure/persistence/{entity}Entity.java
    - infrastructure/persistence/{entity}JpaRepository.java
    - infrastructure/persistence/{entity}RepositoryAdapter.java
    - application/mapper/{entity}Mapper.java
    - application/service/Create{entity}Service.java
    - application/service/Get{entity}Service.java
    - application/service/Update{entity}Service.java
    - application/service/Delete{entity}Service.java
    - application/service/List{entity}Service.java
    - application/exception/{entity}NotFoundException.java
    - application/exception/{entity}ExistException.java
    - presentation/dto/{entity}Request.java
    - presentation/dto/{entity}Response.java
    - presentation/dto/PageResponse.java
    - presentation/dto/ErrorResponse.java
    - presentation/rest/{entity}Controller.java
    - presentation/rest/GlobalExceptionHandler.java
    - presentation/rest/{entity}ExceptionHandler.java

    REST base path: {base_path}{rel_targets_line}

    Next steps:
    - Add validation and invariants in domain aggregate
    - Secure endpoints and add tests (unit + @DataJpaTest + Testcontainers)
    - Wire into your Spring Boot app (component scan should pick up beans)
    """)
    write_file(os.path.join(out_root, "README-GENERATED.md"), readme)

    print(f"CRUD boilerplate generated under: {out_root}")



if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)
