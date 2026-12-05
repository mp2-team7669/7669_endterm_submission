// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Anvil-only fixtures. Compile with solc 0.8.30 targeting Prague and install
// the deployed bytecode at the pinned token and router addresses.
contract TokenFixture {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address recipient, uint256 amount) external {
        balanceOf[recipient] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address owner, address recipient, uint256 amount) external returns (bool) {
        allowance[owner][msg.sender] -= amount;
        balanceOf[owner] -= amount;
        balanceOf[recipient] += amount;
        return true;
    }

    function withdraw(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        (bool success,) = msg.sender.call{value: amount}("");
        require(success);
    }
}

contract RouterFixture {
    address private constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    uint256 private constant OUTPUT = 0.001 ether;

    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    receive() external payable {}

    function multicall(uint256 deadline, bytes[] calldata calls) external payable {
        require(block.timestamp <= deadline);
        for (uint256 i; i < calls.length; i++) {
            (bool success,) = address(this).delegatecall(calls[i]);
            require(success);
        }
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external returns (uint256) {
        address recipient = p.recipient == address(2) ? address(this) : p.recipient;
        // Leave a unit of allowance so the cleanup must execute to reach zero.
        require(TokenFixture(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn - 1));
        require(OUTPUT >= p.amountOutMinimum);
        TokenFixture(p.tokenOut).mint(recipient, OUTPUT);
        return OUTPUT;
    }

    function unwrapWETH9(uint256 minimum, address recipient) external {
        TokenFixture weth = TokenFixture(WETH);
        uint256 amount = weth.balanceOf(address(this));
        require(amount >= minimum);
        weth.withdraw(amount);
        (bool success,) = recipient.call{value: amount}("");
        require(success);
    }
}
