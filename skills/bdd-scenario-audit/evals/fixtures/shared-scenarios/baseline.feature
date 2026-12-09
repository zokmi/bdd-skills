# language: en
Feature: Order access
  Rule: Apply for refunds
    Background:
      Given I am a buyer
    @OR-01 @#42 @P1 @業務邏輯 @API
    Scenario: Refund a shipped order
      When I request a refund for the shipped order BDD-01
      Then the request is rejected
      And there are zero new refund applications

  Rule: Read accounting status
    Background:
      Given I am an accounting clerk
    @OR-02 @#42 @P1 @業務邏輯 @API
    Scenario Outline: Read an order status
      Given order BDD-02 has state "<state>"
      When I fetch its accounting status
      Then I see "<label>"
      Examples:
        | state     | label |
        | paid      | paid  |
        | pending   | due   |
        | cancelled | void  |
