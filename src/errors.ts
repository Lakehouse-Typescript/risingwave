/**
 * SQLSTATE codes this package raises. They are the PostgreSQL codes, so a client
 * can branch on `error.code` the same way it does with PostgreSQL.
 */
export const SqlState = {
	FeatureNotSupported: "0A000",
	DataException: "22000",
	NumericValueOutOfRange: "22003",
	NullValueNotAllowed: "22004",
	InvalidDatetimeFormat: "22007",
	DivisionByZero: "22012",
	InvalidParameterValue: "22023",
	InvalidTextRepresentation: "22P02",
	BadCopyFileFormat: "22P04",
	NotNullViolation: "23502",
	CardinalityViolation: "21000",
	InvalidTransactionState: "25000",
	ReadOnlyTransaction: "25006",
	DependentObjectsStillExist: "2BP01",
	InvalidAuthorization: "28000",
	InvalidCursorName: "34000",
	InsufficientPrivilege: "42501",
	SyntaxError: "42601",
	InvalidName: "42602",
	DuplicateColumn: "42701",
	AmbiguousColumn: "42702",
	UndefinedColumn: "42703",
	UndefinedObject: "42704",
	WrongObjectType: "42809",
	DuplicateObject: "42710",
	GroupingError: "42803",
	DatatypeMismatch: "42804",
	WindowingError: "42P20",
	UndefinedFunction: "42883",
	UndefinedTable: "42P01",
	UndefinedParameter: "42P02",
	DuplicateCursor: "42P03",
	DuplicateTable: "42P07",
	InvalidTableDefinition: "42P16",
	InvalidSchemaName: "3F000",
	InvalidCatalogName: "3D000",
	StatementTooComplex: "54001",
	TooManyConnections: "53300",
	ObjectInUse: "55006",
	QueryCanceled: "57014",
	Closed: "57P01",
	ConnectorError: "58030",
	DataCorrupted: "XX001",
	Internal: "XX000",
} as const;

/** One of the SQLSTATE strings in {@link SqlState}. */
export type SqlStateCode = (typeof SqlState)[keyof typeof SqlState];

/** What an error has besides its message. */
export interface RisingWaveErrorOptions extends ErrorOptions {
	/** Extra context, such as the argument that failed. */
	detail?: string;
	/** What to do about it. */
	hint?: string;
	/** 1-based character offset in the SQL text, for syntax errors. */
	position?: number;
}

/** Every error this package raises on purpose. `code` is a SQLSTATE. */
export class RisingWaveError extends Error {
	/** Always `RisingWaveError`. */
	override readonly name: string = "RisingWaveError";
	/** The SQLSTATE, one of those in {@link SqlState}. */
	readonly code: SqlStateCode;
	/** Extra context, such as the argument that failed. */
	readonly detail?: string;
	/** What to do about it. */
	readonly hint?: string;
	/** Where in the SQL text it is, counted from 1, for syntax errors. */
	readonly position?: number;

	constructor(code: SqlStateCode, message: string, options: RisingWaveErrorOptions = {}) {
		super(message, options);
		this.code = code;
		if (options.detail !== undefined) this.detail = options.detail;
		if (options.hint !== undefined) this.hint = options.hint;
		if (options.position !== undefined) this.position = options.position;
	}
}

/** @internal */
export function notSupported(what: string, hint?: string): RisingWaveError {
	return refused(`${what} is not supported`, hint);
}

/**
 * Something that cannot be done here, with the reason as a whole sentence.
 * @internal
 */
export function refused(message: string, hint?: string): RisingWaveError {
	return new RisingWaveError(SqlState.FeatureNotSupported, message, hint === undefined ? {} : { hint });
}

/** @internal */
export function invalidInput(type: string, text: string): RisingWaveError {
	return new RisingWaveError(SqlState.InvalidTextRepresentation, `invalid input syntax for type ${type}: ${JSON.stringify(text)}`);
}

/** @internal */
export function outOfRange(what = "Numeric"): RisingWaveError {
	return new RisingWaveError(SqlState.NumericValueOutOfRange, `${what} out of range`);
}

/** @internal */
export function divisionByZero(): RisingWaveError {
	return new RisingWaveError(SqlState.DivisionByZero, "Division by zero");
}

/** @internal */
export function invalidParam(name: string, reason: string): RisingWaveError {
	return new RisingWaveError(SqlState.InvalidParameterValue, `Invalid parameter ${name}: ${reason}`);
}

/** @internal */
export function internalError(message: string): RisingWaveError {
	return new RisingWaveError(SqlState.Internal, `internal error: ${message}`);
}

/** @internal */
export function bindError(message: string, hint?: string): RisingWaveError {
	return new RisingWaveError(SqlState.DatatypeMismatch, message, hint === undefined ? {} : { hint });
}

/** @internal */
export const notCollatable = (type: unknown): RisingWaveError =>
	notSupported(`COLLATE on ${type}, which is not a collatable data type,`, "Only VARCHAR can have a collation.");

/** The text of whatever has been thrown, which need not be an error. @internal */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Makes an error with a code of the one that JavaScript throws when calls are nested too deeply. @internal */
export function notTooDeep(error: unknown): unknown {
	if (!(error instanceof RangeError && error.message.includes("call stack"))) return error;
	return new RisingWaveError(SqlState.StatementTooComplex, "the statement is nested too deeply", { cause: error });
}

/** Calls a function of the program that must not fail, and lets Node print a warning when it does. @internal */
export function callback<T>(f: ((value: T) => void) | undefined, value: T): void {
	try {
		f?.(value);
	} catch (error) {
		process.emitWarning(error instanceof Error ? error : String(error));
	}
}

/** @internal */
export const closed = (what = "database"): RisingWaveError => new RisingWaveError(SqlState.Closed, `the ${what} is closed`);

/** Match RisingWaveError and optionally narrow its SQLSTATE. */
export function isRisingWaveError<Code extends RisingWaveError["code"]>(
	error: unknown,
	code: Code,
	...others: Code[]
): error is RisingWaveError & { readonly code: Code };
export function isRisingWaveError(error: unknown, ...codes: RisingWaveError["code"][]): error is RisingWaveError;
export function isRisingWaveError(error: unknown, ...codes: RisingWaveError["code"][]): error is RisingWaveError {
	return error instanceof RisingWaveError && (codes.length === 0 || codes.includes(error.code));
}
