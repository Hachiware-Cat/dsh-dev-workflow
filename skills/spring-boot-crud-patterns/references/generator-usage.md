# CRUD Generator Usage

Quick start(Windows PowerShell 5.1:一行写完,`\` 续行与 `&&` 在这台机器上都不成立):

```
python <skill-base-dir>\scripts\generate_crud_boilerplate.py --spec <skill-base-dir>\assets\specs\product.json --package com.example.product --output .\generated --templates-dir <skill-base-dir>\references\templates
```

`<skill-base-dir>` = `skill` 工具加载本技能时报的 base directory;模板在 `references\templates\`,
不是技能根下的 `templates\`。末尾加 `--lombok` 生成 Lombok 版产物。

Spec (JSON/YAML):
- entity: PascalCase name (e.g., Product)
- id: { name, type (Long|UUID|...), generated: true|false }
- fields: array of { name, type }
- relationships: optional, one of ONE_TO_ONE / ONE_TO_MANY / MANY_TO_MANY, each with
  { name, target, mappedBy? , joinColumn?, optional?, joinTable?{name,joinColumn,inverseJoinColumn} }
  They are mapped on ${Entity}Entity only; the target entity lives in its own feature, so run the
  generator once per entity. The domain aggregate / mapper / adapter still carry `fields` only.

What gets generated (21 files, one feature package):
- REST controller at /v1/{resources} with POST 201 + Location header
- Pageable list endpoint returning PageResponse<T>
- Application mapper (application/mapper/${Entity}Mapper) for DTO↔Domain
- Exception types: ${Entity}NotFoundException, ${Entity}ExistException + ${Entity}ExceptionHandler
- GlobalExceptionHandler with validation + DataIntegrityViolationException→409

DTOs:
- Request excludes id when id.generated=true
- Response always includes id
- Request components carry type-level jakarta.validation constraints (`@NotBlank` for String,
  `@NotNull @DecimalMin("0.0")` for BigDecimal, `@NotNull` for other wrappers) so the controller's
  `@Valid` is not a no-op; tighten them per business rule

Naming:
- Table name and REST resource are the same plural (`@Table(name = "products")` ↔ `/v1/products`),
  pluralization is a naive `+s` — rename in the generated files if your lexicon differs

JPA entity:
- `@`Id with `@`GeneratedValue(IDENTITY) for numeric generated ids
- Constructor injection everywhere (services/controller/adapter); `--lombok` switches to
  `@RequiredArgsConstructor` + `@Getter/@Setter` instead

Notes:
- Provide all templates in references/templates/ (see templates/README.md)
- `--lombok` also keeps annotations free of stray blank lines
